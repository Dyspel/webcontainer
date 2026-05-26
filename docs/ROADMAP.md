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
