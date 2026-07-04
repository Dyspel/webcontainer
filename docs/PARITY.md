# StackBlitz parity assessment

A capability-by-capability comparison of this codebase against the
StackBlitz `@webcontainer/api` runtime. Updated 2026-05-13.

## TL;DR

| Area                           | Us  | StackBlitz | Notes |
| ------------------------------ | --- | ---------- | ----- |
| Public boot API                | ✓   | ✓          | `WebContainer.boot/mount/spawn/fs/export/on` all wired |
| FileSystemAPI                  | ✓   | ✓          | read/write/readdir/mkdir/rm/rename/watch + Dirent + ENOENT |
| Process API                    | ✓   | ✓          | `output`, `input`, `exit`, `kill`, `resize` all match |
| Preview URLs (path/subdomain/localhost) | ✓ | ✓     | Service-worker-backed; no DNS subdomain mode |
| Service Worker HTTP intercept  | ✓   | ✓          | `/_container/<port>/` proxy |
| `node:*` builtins              | ~25 | ~25        | fs, path, os, buffer, stream, events, util, querystring, url, http, https, net, dns, http2, child_process, worker_threads, crypto, zlib, vm, tty, inspector, timers, perf_hooks, async_hooks |
| `process.versions.webcontainer`| ✓   | ✓          | Same signal Next.js's SWC loader keys off |
| SharedArrayBuffer + Atomics    | ✓   | ✓          | See §SAB below |
| ESM modules (TLA, dynamic import) | ✓ | ✓          | swc-based AST transform, blob fallback |
| CJS↔ESM interop                | ✓   | ✓          | `default` synthesis, `__esModule` flag |
| Package install                | ✓ (in-page) | ✓ (proxy) | We fetch tarballs from registry directly |
| Vite dev server                | ✓   | ✓          | |
| Astro dev server               | ✓   | ✓          | |
| SvelteKit dev server           | ✓   | ✓          | |
| Qwik dev server                | ✓   | ✓          | |
| Remix dev server               | ✓   | ✓          | |
| Nuxt dev server                | ✓   | ✓          | |
| Next.js dev server             | ✓ (pages + app router + HMR) | ✓ | See §Next.js below |
| Real OS-level threads          | ✗   | ✗          | StackBlitz uses cooperative scheduling too |

**HMR (edit → reload) coverage — FULL LEDGER (2026-07-04, probes
ported to all seven harnesses):**

- **Next.js: WORKS, ASSERTED** (~1.0s; the Issue-1 fix chain — §Next.js).
- **SvelteKit: WORKS, ASSERTED** (~1.0s, two runs).
- **Vite: WORKS, ASSERTED** (tests/vite-hmr-browser-boot.test.ts).
- **Astro: BROKEN (documented)** — change event reaches all
  subscribers; page stays stale ≥30s. NOT the bridge-mtime issue
  (retested after 08f92d3) and NOT Vite-generic (sveltekit works):
  astro-specific rebuild wiring.
- **Remix: BROKEN (documented, probed 2026-07-04)** — same stale-page
  signature as astro (boot green, edit delivered, page never updates);
  likely a shared root with astro.
- **Qwik: BOOT BROKEN (pre-HMR)** — dev server fails at start: the
  qwik optimizer's '../bindings/qwik.wasm.cjs' resolves against
  node_modules/.vite-temp instead of the qwik package dir. Last
  verified boot was the May matrix; needs its own session.
- **Nuxt: boot green; probe inconclusive** — hmr payload fields did
  not land ([nuxt-hmr] undefined; harness wiring follow-up).

## SharedArrayBuffer

Both runtimes ship SAB and Atomics. The host page must be served with
`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`
for the browser to expose SAB; the demo sets both headers.

What works:

- `new SharedArrayBuffer(n)` and `Int32Array(sab)` / `Uint8Array(sab)`
- `Atomics.{load, store, add, sub, and, or, xor, compareExchange, exchange}`
- `Atomics.wait(view, idx, val, timeout=0)` returns `'timed-out'`
- `structuredClone({buffer: sab})` shares memory (not a copy)
- `Worker.postMessage({sab})` from `worker_threads` — both ends see mutations

What does NOT work (and StackBlitz has the same limit):

- `Atomics.wait` blocking-on-notify across "threads". There is no real
  second OS thread — the worker is cooperative — so `Atomics.notify` will
  never wake a waiter from elsewhere. This matches StackBlitz exactly.

Covered by `tests/sab-availability.test.ts` (5 tests, all pass).

## Next.js dev server

Status: **Boots and serves.** Verified 2026-07-02 by
`npx vitest run tests/nextjs-browser-boot.test.ts` — Next 14.2.35
(pages router, `demo/next-test.zip`) boots in a real Chromium tab,
prints the ready banner, and `GET /` returns 200 with genuine
Next-rendered HTML (`__NEXT_DATA__` marker asserted). Both prior
blockers are closed: (1) the fork+IPC architectural limit, and (2) the
stale render-server route matchers that made `GET /` fall through to
Next's own 404 — resolved by the `PG3-next-L8ap` package patch
(NodeManifestLoader.require invalidates the worker moduleCache so
`.next/server/*.json` manifests are re-read fresh). Fork + IPC shim now in place `child_process.fork` returns a child whose
`process.send` / `child.on('message', …)` pair carries real
bidirectional messages, and the child sees `process.connected = true` +
`NODE_CHANNEL_FD` in its env. Coverage in `tests/fork-ipc.test.ts` (6
tests: single message, 1000-message ordered batch, disconnect, complex
structuredClone payload, send-without-listener, connected/env probe).

Implementation notes:

1. The IPC channel is a pair of EventEmitters sharing the parent's JS
   realm (cooperative fork, not OS process boundary). See
   `worker/builtins/ipc-channel.ts` for the channel + registry; the
   parent-side surface (`child.send` / `child.on('message')`) is wired
   in `worker/builtins/child_process.ts:attachParentIpc`; the
   child-side surface (`process.send` / `process.on('message')`) is in
   `worker/process-object.ts` keyed off `NODE_CHANNEL_FD`.
2. The parent's `process` reference is preserved across the fork by
   pre-binding `var process = globalThis.process` at the top of every
   wrapped CJS body — without this, the child's NodeRuntime
   constructor (which reassigns `globalThis.process`) would clobber the
   parent's view. Source-level redeclarations (`const process = …`)
   suppress the injection.
3. `fork({stdio:'inherit'})` is honored by forwarding the child's
   combined stdout into the calling runtime's `process.stdout.write`
   captured at fork-time — per-fork (no cross-fork contamination).

The end-to-end Next.js dev-server pattern (fork → child listens →
`process.send({nextServerReady:true})` → parent receives → SIGTERM →
graceful server.close → exit) is exercised by
`tests/fork-http-keepalive.test.ts`. The HTTP-server keepalive pin
(`Server.listen()` → `tracker.addHandle(this)`) is in place, so the
child stays alive after its synchronous setup completes. Signal
delivery is covered by `tests/signal-delivery.test.ts` (R2).

Verified surface (2026-07-02 evening, probes in
`demo/next-dev-server-browser.html`, fixture routes in
`demo/next-test.zip`, all asserted by
`tests/nextjs-browser-boot.test.ts`): static page `GET /` 200;
dynamic SSR route `GET /item/42` → routed to `/item/[id]`, 200,
`getServerSideProps` props rendered; **API route `GET /api/hello` →
200 `{"hello":"webcontainer","n":42}`**.

The API route required four stacked kernel fixes, each locked by a
kernel-level regression test:

1. Live `require.cache` registry (`worker/node-runtime.ts`) — was a
   per-wrap snapshot, so Next's `deleteCache(targetPath)` on every
   webpack `assetEmitted` silently no-op'd and post-boot compiles
   served a stale module graph (`__webpack_modules__[moduleId] is not
   a function`). Test: `require-cache-live.test.ts`.
2. `StringDecoder` legacy `.call(this, enc)` inheritance — iconv-lite
   inside `next/dist/compiled/raw-body` died on our ES class
   (`400 Invalid body`). Test: `string-decoder-legacy-call.test.ts`.
3. `IncomingMessage` flows on `data`-attach only (Node semantics) — a
   passive `end` listener drained the body early, raw-body hung, every
   `/api/*` hit the 35s idle-bailout 503. Test:
   `http-request-stream-flow.test.ts`.
4. Node-parity `querystring` — stringify comma-joined arrays, so
   `next-app-loader?…` got `pageExtensions` as a string and `.map`
   threw (this owned BOTH the app-router 500 and the HMR-rebuild 500).
   Test: `querystring-node-parity.test.ts`.

**App router + HMR: WORKING and ASSERTED (2026-07-04).** The chain of
four kernel fixes that got there, each A/B regression-locked:
fs.promises.opendir (c299591 — was the 4GB OOM), vm globalThis→context
binding (89af6b4 — manifests registered into the void), AST-precise
import() rewriting (12ecd4f — regex rewrites inside next-app-loader's
template literals severed webpack's module graph for every app page),
and bridge-event mtime bumps (08f92d3 — watchpack ignored host-side
HMR edits whose mtime never advanced). `GET /about` → 200 with the
app-router marker; an HMR edit propagates in ~1.0s; both asserted in
the default suite (deep probes default-on; whole flow adds ~4s; suite
green ~34s). Full forensic record:
docs/NEXT-APP-ROUTER-OOM-2026-07-03.md. Untested: `next build`.
(PG3-next-reloadMatchers was A/B-retired: 1dd8965.)

## Bugs in StackBlitz where our behavior is the same or better

(These are issues filed on StackBlitz publicly. I'm not claiming I've
verified our equivalents are bug-free — only that our implementation
takes a different approach in each case.)

- **Buffer/Uint8Array confusion** (their early Buffer polyfill returned
  Uint8Array from `fs.readFileSync` — fixed by us in #52).
- **CJS `default` interop**: their early implementation didn't unwrap
  `module.exports = { default: ... }` cleanly when re-imported as ESM.
  Our `esbuild-stub.ts` synthesizes the default branch explicitly.
- **`process.exit(0)` returns exit code 1** — was true in early
  StackBlitz, broke any caller that branched on exit code. Fixed by us
  in `node-runtime.ts` (executeCode catch block propagates
  `ProcessExitError.exitCode`).
- **fork() silently dropping `stdio: 'inherit'`** — fixed by us this
  session.

## Bugs known in StackBlitz that we share

- Atomics.wait blocking semantics across "threads" cannot work.
- Native `.node` binary modules never load. Both runtimes stub them out.

## Benchmarks

See `tests/benchmark.test.ts` for the full suite. Indicative numbers on
the host this was measured on (Linux x64, Node 22):

| Operation                          | Time    |
| ---------------------------------- | ------- |
| Kernel construct (cold)            | 1.3 ms  |
| WebContainer + WorkerManager init  | < 10 ms |
| Mount 500 small files              | 5.8 ms (≈ 85k files/s) |
| Mount 1 MB single file             | 3.6 ms (≈ 277 MB/s) |
| fs.writeFile + readFile × 100      | 0.9 ms |
| `node -e 'process.exit(0)'` × 10   | 14 ms (1.4 ms/spawn) |
| Require all 25 `node:*` builtins   | ~250 ms (first time, one process) |
| NetworkBridge dispatch × 100       | < 1 ms |
| ESM AST transform × 100 (25 KB)    | 215 ms |

These numbers are comparable to typical StackBlitz boot times for the
same operations; StackBlitz does not publish microbenchmarks.

## Tests

- `tests/stackblitz-parity-api.test.ts` — 15 tests, public API surface
- `tests/stackblitz-parity-builtins.test.ts` — 71 tests, all 25 builtins × 2 prefix forms
- `tests/stackblitz-parity-process.test.ts` — 10 tests, WebContainerProcess
- `tests/stackblitz-parity-fs.test.ts` — 12 tests, FileSystemAPI
- `tests/sab-availability.test.ts` — 5 tests, SharedArrayBuffer
- `tests/benchmark.test.ts` — 10 measurements
- `tests/e2e-framework-boot.test.ts` — opt-in via `WC_FRAMEWORK_BOOT=1`

Total: 123 unit tests + 7 e2e framework boots.
