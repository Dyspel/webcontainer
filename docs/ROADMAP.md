# Roadmap

What's left between this codebase and a production WebContainer.
Items are ordered by impact-per-effort, with acceptance criteria so
"done" is provable.

## R1 — fork + IPC shim (DONE)

**Why:** Currently blocks Next.js dev server (documented as architectural
limit in PARITY.md §Next.js). Also blocks Express cluster, Puma,
ts-node's REPL, any code that does `child.on('message', …)`.

**Implementation:**
- `child_process.fork(modulePath, args, opts)` returns a ChildProcess
  with `.send(msg)` / `.on('message', fn)` IPC, plus the child's
  `process.send(msg)` / `process.on('message', fn)`.
- Backed by a pure-JS bidirectional message channel between the
  parent and the cooperative-fork child runtime — both processes run
  in the same JS realm in our model, so the channel is just a Set of
  listeners.
- Child sees `process.connected = true` and `process.send` works.

**Acceptance:**
- Test: parent forks, sends `{hello: 1}`; child receives, replies
  `{world: 2}`; parent receives.
- Test: parent sends 1000 messages in a tight loop; child receives
  exactly 1000 in order.
- Test: `child.disconnect()` causes child `process.on('disconnect')`
  to fire, then child exits when no other handles pin it.

## R2 — Real signal delivery (DONE)

**Why:** `process.on('SIGTERM', …)` didn't fire when
`child.kill('SIGTERM')` was invoked from the parent — the child's
listener was registered, but our spawn didn't dispatch.

**Implementation shipped:**
- `ChildProcess.kill(signal)` was already routing through
  `containerProcess.emitSignal` → `controls.emitProcessEvent(signal)`,
  which fires the signal on the child runtime's `processEvents`
  emitter. Existing.
- Default action: when `emitProcessEvent` finds zero listeners for a
  terminating signal (`SIGHUP/SIGINT/SIGQUIT/SIGTERM/SIGUSR1/SIGUSR2/SIGABRT`),
  the runtime force-exits with `128 + signo`. Added in
  `worker/node-runtime.ts`. SIGKILL stays on the immediate-termination
  branch (cannot be caught).

**Acceptance:** `tests/signal-delivery.test.ts` (4 tests, all pass):
SIGTERM-with-handler, SIGUSR1-with-handler-no-terminate, SIGTERM-no-handler-default-terminate,
SIGKILL-no-handler-fires.

**Next.js HTTP-server keepalive pin** (companion to R1+R2): already
in place via `Server.listen()` calling `tracker.addHandle(this)` in
`worker/builtins/http.ts`. Verified end-to-end by
`tests/fork-http-keepalive.test.ts` (2 tests, all pass): the Next.js
pattern (fork → child listens → child sends `{nextServerReady:true}`
→ parent receives → parent SIGTERMs → child closes server → exits)
now works.

## R3 — npm compat probe (DONE — 54 packages live)

**Status:** `tests/top-n-matrix.test.ts` covers 54 top packages with
real `npm install --ignore-scripts` fixtures under
`/tmp/top100-fixtures/<pkg>/`. Each runs `require('<pkg>')` followed
by an API-shape assertion inside our runtime.

**Score:** 53/54 pass + 1 documented limit (typescript).

53 PASS: axios · lodash · dayjs · zod · commander · chalk · debug ·
dotenv · glob · fast-glob · nanoid · uuid · picomatch · kleur · mime ·
ms · supports-color · ansi-styles · color-name · escape-html · react ·
react-dom · react-is · prop-types · prettier · semver · minimist · yargs ·
mkdirp · rimraf · ajv · acorn · classnames · js-yaml · moment · date-fns ·
crypto-js · form-data · lru-cache · js-tokens · strip-ansi · which ·
chokidar · cors · body-parser · express · http-proxy · node-fetch · ws ·
inquirer · ora · pino · winston

1 KNOWN LIMIT: `typescript` — its 9 MB `lib/typescript.js` is wrapped
in a single arrow-IIFE `((module) => { ... })(...)` and our AST
rewrite pipeline emits a stray `)` inside that shape. Annotated via
the `knownLimit` field on the probe; the test asserts that it still
fails so the moment the underlying bug is fixed, the annotation
becomes self-clearing.

**Stream compat fix shipped under this R3:** introduced `StreamCompat`
in `worker/builtins/stream.ts` — a function-style constructor that
satisfies both `class X extends require('stream') {}` AND the older
`Stream.call(this)` idiom that readable-stream (and via it,
winston/pino/mongoose/browserify and a long tail of npm) uses. Without
this, every package that descends from readable-stream's class chain
threw "Class constructor Readable cannot be invoked without 'new'".

**To extend beyond 54:** add a new probe to the `probes` array in
`tests/top-n-matrix.test.ts` and add its install fixture under
`/tmp/top100-fixtures/`. Probes are deliberately lenient: they verify
the module loads and exposes its documented API surface; they don't
re-run the package's own test suite (that's the package's own CI's
job).

## R4 — TLS surface + relay-routed connect (DONE — relay needs host deploy)

**Status:** `worker/builtins/tls.ts` is shipped. Full surface
(TLSSocket, connect, createSecureContext, createServer, DEFAULT_*
constants, rootCertificates, checkServerIdentity, getCiphers).
`tls.connect()` returns a Duplex immediately and:

- If `process.env.WC_TLS_RELAY_URL` is set, opens a WebSocket to
  the relay, sends `{op:"connect",host,port,servername,ALPNProtocols}`,
  pipes bytes bidirectionally. Emits `secureConnect` + `connect`
  on relay success. The relay protocol is single-frame JSON for
  control + binary frames for payload.
- Otherwise emits a deferred 'error' with code EPROTONOSUPPORT and
  an actionable message pointing at WC_TLS_RELAY_URL.

Coverage: `tests/tls-surface.test.ts` (3 tests, all pass).

What's NOT shipped: the host-side relay itself. That's a deploy
artifact, not a library — websocketd in front of stunnel, or a
small `ws → net.Socket` proxy if you control the host. Documented
in `docs/PARITY.md §TLS`.

## R4-old — original notes (kept for archaeology)

**Why:** `net.createConnection` over TLS currently throws "TLS not
supported." Real apps (postgres, mongo, redis cloud) need this.

**Implementation:**
- `tls.connect(opts)` returns a Duplex stream.
- For HTTPS-ish hosts (port 443, 8443, common DB ports), route via
  the existing fetch path with `Upgrade: tcp` header to a relay
  endpoint configured on the host. Reuses the SW bridge.
- For non-relayed hosts, throw with a meaningful "configure a relay"
  pointer (instead of silent failure).

**Acceptance:**
- Test: `tls.connect({host, port})` against a mock relay that echoes
  bytes back; round-trip works.

## R5 — Native module WASM stubs (DONE — 6 stubs live)

**Status:** `worker/builtins/native-stubs.ts` exposes virtual
modules for the six native-binary packages that broke in our
previous matrix runs: `sharp`, `canvas`, `better-sqlite3`, `bcrypt`,
`fsevents`, `node-gyp-build`. Each stub tries a pure-JS / WASM
alternative first (`sharp-wasm`, `@napi-rs/canvas-wasm32-wasi`,
`sql.js`, `bcryptjs`), and falls back to a Proxy that throws an
actionable error pointing at the install command. Coverage:
`tests/native-module-stubs.test.ts` (7 tests, all pass).

Outcome: packages that pull in any of these names now `require()`
cleanly. Examples this unblocks: anything that runs `try {
require('fsevents') } catch {}` for macOS-only watching (chokidar,
all of its downstream); anything probing `bcrypt` vs `bcryptjs`
with a `try-fallback` pattern; SSR frameworks that prebuild
sharp-encoded images.

## R5-future — Real WASM ports

**Why:** Packages doing `require('sharp')` / `require('canvas')` /
`require('better-sqlite3')` either crash or stub-fail. Each one needs
a WASM-recompiled equivalent or a meaningful stub.

**Implementation:**
- Document the stub-injection pattern (already done for sharp at
  mount time in framework-boot.test.ts).
- Add a registry mapping `<package-name> → <wasm-package-name>` for
  the common cases.
- Initially populate with `sharp` → `sharp-wasm`, `canvas` →
  `@napi-rs/canvas-wasm32-wasi`, `better-sqlite3` → `sql.js`.

**Acceptance:**
- Documented mapping in `docs/native-module-fallbacks.md`.
- Test that `require('sharp')` returns the wasm equivalent or a stub.

## R6 — Persistence: snapshot/restore (DONE for kernel boundary)

**Status:** Round-trip pinned by 7 tests in
`tests/persistence-roundtrip.test.ts`: UTF-8 file, binary file,
symlink (target preserved), nested directory tree, 1 MB file
(base64 path), empty file, deterministic-output.

What's NOT yet shipped:
- File modes / mtimes / xattrs — the kernel inode struct doesn't
  currently track these, so the snapshot can't preserve them.
- The IndexedDB / OPFS browser backend's actual storage round-trip
  is only exercised by type-checking the surface in
  `src/persistence.ts`; the real save/load cycle needs a
  browser harness which CI doesn't run.

## R6-old — original notes

**Why:** PersistenceManager exists but the round-trip isn't verified
end-to-end with symlinks, modes, mtimes.

**Implementation:**
- Test the export → save → restore → diff cycle.
- Fix whatever's missing.

**Acceptance:**
- Test: mount tree A, snapshot, mount tree B with snapshot, observe
  every original file is back including symlinks pointing at the
  right target.

## R7 — Multi-tab via SharedWorker (RPC SCAFFOLDING DONE)

**Status:** `src/shared-worker-entry.ts` is the worker-side
contract — `createSharedWorkerHandler(KernelCtor)` returns an
onConnect that wires multiple MessagePorts to one shared kernel
+ WorkerManager. Coverage: `tests/shared-worker.test.ts` exercises
hello/ack with shared instanceId, broadcast of fs-write events
to other tabs, and spawn-output fan-out (Node MessageChannel
substituting for SharedWorker's port pair).

What's NOT shipped: the browser-side bootstrap — `new
SharedWorker(url)` from page-side code, Service Worker routing
preview iframes to the correct tab, BroadcastChannel-based visual
refresh. All needs a real-browser harness.

## R8 — Performance pass (DONE)

**Status:** `docs/perf-baseline.md` published with measured
numbers for cold boot, mount throughput, fs round-trip, process
spawn, module resolution, NetworkBridge dispatch, ESM→CJS
transform. Every benchmark in `tests/benchmark.test.ts` has a
regression-gate upper bound so values can't silently drift slower.

## R10 — Phase 6: real OS-thread `worker_threads` (DONE — proven parallel)

**Why:** Pre-2026-05-26, `new Worker(...)` ran cooperatively on the same
event loop as the caller. CPU-bound work blocked the main thread,
cross-thread `Atomics.wait`/`notify` couldn't actually wake, and
`SharedArrayBuffer` was shared "with yourself." This was the only
remaining true capability gap vs. StackBlitz — everything else was
integration work; threads were a missing primitive.

**Implementation shipped:**
- `worker/real-worker-spawner.ts` defines the `RealWorkerHandle`
  contract: spawn → bidirectional postMessage (with transferList) →
  online/error/exit lifecycle.
- `worker/real-worker-node.ts` backs the contract with
  `node:worker_threads` for Node-hosted (vitest, CI) runs. SABs in
  `workerData` or postMessage payloads retain identity (Node's
  structured clone treats SAB as a shared reference); user code's
  `Atomics.wait`/`notify` futexes across the boundary.
- `worker/real-worker-browser.ts` does the same with
  `new Worker(blobURL)` for browser hosts that are cross-origin-isolated
  (COOP+COEP, see `docs/COOP-COEP.md`). Feature-detection via
  `hostSupportsRealWorkers()` checks `globalThis.Worker`,
  `SharedArrayBuffer`, and `crossOriginIsolated === true`; falls back
  to cooperative emulation if any is missing.
- `worker/builtins/worker_threads.ts:Worker.postMessage(value,
  transferList?)` plus `EmulatedPort.postMessage` accept the
  transferList signature; the real-thread path forwards it through
  to the underlying `Worker.postMessage(value, transferList)`,
  detaching the sender's ArrayBuffer on transfer.
- **Default-on**: the real-thread spawner registers automatically
  whenever a back-end is available (`hostSupportsRealWorkers()` in
  the browser, `tryLoadNodeWorkerThreads()` in Node). `WC_REAL_THREADS=0`
  (or `"false"` / `"off"`) is the explicit opt-OUT for hosts that
  need to force cooperative — headerless browser deploys without
  COOP/COEP, or specific tests that exercise the fallback path. The
  cooperative emulation stays as the zero-config fallback when no
  real-worker back-end is loadable.

**Scheduling-race fix**: `worker_threads.ts:Worker` now participates
  in the runtime's `HandleTracker`. Without this, the kernel-runtime's
  250ms exit-grace window (`node-runtime.ts:809-820`) terminated the
  script before a second Worker's `exit` could fire, swallowing every
  event after the first Worker. Pinned by
  `tests/worker-threads-multi-spawn.test.ts` (4 sequential + 2
  concurrent Workers in one guest process, all observed cleanly).

**Acceptance (all three tests in
`packages/webcontainer/tests/worker-threads-parallel.test.ts`, plus
the benchmark in `packages/webcontainer/tests/benchmark.test.ts`):**
- ✓ Two CPU-bound workers (200ms tight loops each) complete in
  `~serial_time / 2` wall-clock on a 2+ core host. Tolerance ±25%
  via `expect(parallel).toBeLessThan(serial * 0.75)`. Measured
  speedup on a 32-core host: 2.02×.
- ✓ `parentPort.postMessage` round-trips a SharedArrayBuffer; parent
  observes a worker's `Atomics.store` through the same backing store
  (proves SAB identity preserved across the boundary).
- ✓ `Worker.postMessage(value, [ab])` detaches the sender's
  ArrayBuffer to `byteLength=0` (ownership transferred, not cloned).
- ✓ `tests/benchmark.test.ts` "worker_threads parallel speedup"
  benchmark with regression upper bound `parallel < serial * 0.75`
  — printed to console.error for capture.
- ✓ All existing `tests/*worker-threads*.test.ts` and
  `tests/*real-worker*.test.ts` continue to pass.

**Known limit:** filename-mode workers (`new Worker('./file.js')`
without `{ eval: true }`) stay on the cooperative path. The kernel
doesn't replicate the parent's VFS / require pipeline inside the
real Worker, so any code that needs `require('fs')` inside a Worker
must use eval mode. Documented at `worker_threads.ts:38-40`.

## R9 — Phase 9 dev-server matrix (DONE — ✅ ALL 7 FRAMEWORKS at 200)

**Status (2026-05-24):** all 7 frameworks in the browser-boot test
matrix dispatch GET / through the kernel network bridge and receive
`httpStatus=200` with real SSR HTML:

- Vite      — 200 (bodyLen varies; matrix anchor)
- Astro     — 200, bodyLen=264
- SvelteKit — 200, bodyLen=1045
- Qwik      — 200, bodyLen=41662
- Remix     — 200, bodyLen=1134
- Nuxt      — 200
- Next.js   — 200, bodyLen=1224, banner `▲ Next.js 14.2.35`

This supersedes the earlier "⚠️ VITE ONLY" snapshot. Per-framework
measured values are tracked in `docs/framework-200s.md`; the
Next.js architectural limit (fork+IPC required, not a polyfill bug)
remains documented in `docs/PARITY.md`.

---

Total estimated effort: weeks. This commit ships R1 and R2 with
proof tests. Subsequent commits address R3+ in order.

---

## Brutal completion assessment (2026-05-26)

The R-list above is the polished version. This section is the candid
version, written after a three-agent audit of docs / tests / parity
tooling. See `real_roadmap.md` for the running internal log.

**Headline: ~80% solid, 20% polished-over.** The kernel is real. The
overclaim is concentrated in two places: Phase 9 framework numbers,
and the silently-missing Phase 6 (real OS threads).

### What's actually solid

- 153 unit/integration tests, 32 builtins in `worker/builtins/`,
  6 native-module WASM stubs, persistence round-trip (content),
  TLS surface, signal delivery, fork+IPC.
- API surface is a strict superset of real WebContainer: 58 upstream
  symbols + 47 Dyspel extensions, 0 missing.
- Vite + Next.js browser-boot harnesses run by default (no env gate).
- React in-browser boots in 3/4 configurations (4th is no-DOM, expected
  skip).
- `compat-testing/` Playwright harness boots 10/10 framework dev-servers
  (Next, Nuxt, SvelteKit, Remix, Astro, Vite-React, Vite-Vue, SolidStart,
  Qwik, Angular) in real Chromium — but it's only exercised via
  `scripts/parity.mjs --full`, not in default CI.

### Overclaims to fix

1. **Nuxt may be false-green.** `packages/webcontainer/tests/nuxt-browser-boot.test.ts:56-63`
   says *"Nitro/h3's HTTP listener doesn't register with the kernel
   network bridge, so the test still times out"* — yet `nuxtBlocked=false`
   and `framework-200s.md` lists Nuxt at 200. **Investigate before
   shipping any "all 7 green" claim.**
2. **10K compat headline is 0/10000 pass.** ~97.83% are host-side
   `EAGAIN: too many processes` (fork-bombed shard runner in
   `compat-testing/run-shard.mjs`), not kernel bugs. Real kernel
   failures: ~217/10000 (~2.17%). The headline number is meaningless
   until the runner gets process budgeting.
3. ~~**Phase 4 WebSocket Service Worker shim is unmerged** on branch
   `worktree-ws-shim`. 7 unit tests green, browser-side unverified.~~
   **LANDED 2026-05-26.** On `main` as `8319074` (+ hardening `a9a27c5`).
   Kernel-level relay integration test `tests/ws-shim-relay-integration.test.ts`
   (8 cases, no Playwright required) wires `ServiceWorkerBridge` against
   `NetworkBridge` via the same adapter used at
   `src/webcontainer.ts:621`. Browser Playwright e2e still future work.
4. ~~**`esbuild-stub.ts` passes JS through unchanged.** TS/JSX
   transformation is non-functional for `.ts`/`.tsx`/`.jsx` in the
   in-browser dev pipeline. R4's "DONE" status covers TLS, not esbuild.~~
   **PARTIALLY CLOSED 2026-05-26 (Phase 11).** Cache + wiring landed:
   the kernel's require chain consults `__wc_esbuild_sync.lookup` at
   `worker/node-runtime.ts:1247`, and cache-miss throws
   `[wc:phase11]` with the attempted URL list. Real end-to-end
   transform requires a require-time prewarm pipeline (deferred).
   See real_roadmap.md eighth-update.
5. **~~Phase 6 (real `worker_threads` via SAB+Atomics) is 0% started~~**
   — CORRECTION (2026-05-26): the real-thread infrastructure was
   already in place; what was missing was default-on registration,
   transferList plumbing, a multi-Worker scheduling-race fix, a
   single-process parallelism proof, and a benchmark exercising the
   WC layer. All shipped under R10 above with a measured ≥1.33×
   speedup gate. Cooperative emulation stays as the zero-config
   fallback when no real-worker back-end is loadable.
6. **Next.js 200 reflects dev-boot path only.** The deeper fork+IPC
   limit is acknowledged in `docs/PARITY.md` but glossed by R9's
   green checkmark.
7. **`cluster` module not shipped.** `dns`/`dgram` are stubs.

### Fragile / known-flaky

- HMR cross-runtime `fs.watch` fire (hard `it.skip` in
  `phase7-fs-fidelity.test.ts`, "known flake")
- Phase 2 TLA case (hard `it.skip` in `phase2-interop.test.ts`,
  needs two-pass transform)
- IndexedDB / OPFS persistence — only type-checked, no e2e

### Multi-hour plan (≈6 hr core, ≈9 hr with stretch)

Ordered by leverage. Each item has a verifiable acceptance criterion.

| # | Task | Hours | Risk | Acceptance |
|---|---|---|---|---|
| P1 | Verify Nuxt real-or-fake | 0.5–1 | low | Test result matches doc claims, OR Nuxt downgraded in framework-200s.md + real_roadmap.md |
| P2 | Truth-up ROADMAP.md vs real_roadmap.md | 0.5 | low | Phase 6 added to R-list; R9 carries browser-mode caveat; R4 marked PARTIAL on esbuild |
| P3 | Fix 10K compat shard fork-bomb | 1–2 | low | EAGAIN count drops to ~0; new pass/fail number is build-on-able |
| P4 | ~~Land WS SW shim → main~~ + browser CI gate | 1 | med | ~~Merged on main~~ ✅ landed `8319074`+`a9a27c5`+`ws-shim-relay-integration.test.ts`. Remaining: Playwright test proves WS through SW in real Chromium |
| P5 | Promote compat-testing to default CI gate | 1 | low | `node scripts/parity.mjs` (no `--full`) exits non-zero on any framework regression |
| P6 | ~~Real esbuild TS/JSX transform (stretch)~~ | 2–3 | med | ✅ LANDED 2026-05-26 — pre-walk pipeline closes the require-time gap; sourcemap mapper unit-tested; .ts/.tsx execute through kernel end-to-end. Open: guest-visible stack rewriting (intercept at evalModule's catch). Commits: `9a2040c..bc617b9` |
| P7 | Resolve 5 flagged housekeeping items (stretch) | 0.5 | low | Working tree clean except items explicitly skipped |

### Out of scope for the next session

Roadmap-level, not session-level. Each is ≥1 full session on its own:

- ~~Phase 6 (real `worker_threads` via SAB+Atomics)~~ — DONE, see R10 above
- `cluster` module
- Real `.node` native modules
- Rolldown / native hashing
- IndexedDB / OPFS persistence end-to-end
- SharedWorker browser-side bootstrap

### Phase 6 plan (separate session — hardest remaining work)

**Goal:** Replace cooperative-emulation `worker_threads` in
`packages/webcontainer/worker/builtins/worker_threads.ts` with a real
Web Worker per `new Worker(...)` call, communicating via a
`SharedArrayBuffer` ring buffer with `Atomics.wait` / `Atomics.notify`
for cross-thread synchronization.

**Why it's hard:**
- Requires `crossOriginIsolated` context (COOP/COEP headers), which
  the kernel host must guarantee.
- The kernel itself currently runs single-threaded on one Web Worker;
  Phase 6 effectively introduces nested workers (parent kernel
  spawns child kernels) and a per-child message channel.
- All 32 builtins in `worker/builtins/` currently assume single-thread
  execution; any module with shared state (fs, process registry,
  network bridge) needs an explicit cross-thread contract.
- `MessagePort` with `transferList` semantics needs faithful emulation
  through the SAB channel (binary handoff, not just JSON).

**Acceptance (test must prove true parallelism):**
- New test: two CPU-bound workers (e.g., 200 ms tight loops each)
  complete in roughly `serial_time / 2` wall-clock on a 2+ core host,
  not `2 × serial_time`. Tolerance ±25%.
- `parentPort.postMessage({foo: 1})` round-trips through SAB.
- `transferList` with an `ArrayBuffer` actually transfers ownership
  (sender's reference becomes detached).
- All existing `tests/*worker-threads*.test.ts` continue to pass.
- `tests/benchmark.test.ts` adds a "worker_threads parallel speedup"
  benchmark with a regression upper bound.

**Risks:**
- COOP/COEP may break some kernel features that currently work
  cross-origin.
- The fs / network builtins may have hidden assumptions about
  single-thread that require structural refactors.
- Some host environments don't grant `SharedArrayBuffer` even with
  the right headers — needs a clear feature-detection + fallback
  story to today's cooperative emulation.

Estimated effort: 1–2 multi-hour sessions, with the structural
refactor of shared-state builtins likely being the long pole.
