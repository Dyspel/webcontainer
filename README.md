# @dyspel/webcontainer

[![npm version](https://img.shields.io/npm/v/@dyspel/webcontainer/next?label=npm)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![license](https://img.shields.io/npm/l/@dyspel/webcontainer)](LICENSE)
[![types included](https://img.shields.io/npm/types/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![unpacked size](https://img.shields.io/npm/unpacked-size/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer?activeTab=code)

An open-source runtime that runs Node.js natively in the browser, compatible with the [`@webcontainer/api`](https://webcontainers.io/) interface and built on a Rust/WASM kernel.

This is an independent project. It is not affiliated with, endorsed by or supported by StackBlitz, the makers of WebContainers and `@webcontainer/api`.

Provides a virtual filesystem, process management, shell, npm support, and Node.js compatibility — all running entirely in the browser with no backend server.

> **Drop-in on API *shape*.** Most code that targets `@webcontainer/api`
> ports unchanged. `WebContainer.boot()` is
> **sandboxed by default**: in a browser the container runs in an
> opaque-origin iframe with no access to host cookies, storage, or DOM.
> Pass `isolation: 'same-realm'` to opt out. See [Security](#-security-sandboxed-by-default)
> below and the honest [compatibility scoreboard](docs/CAPABILITY-MATRIX.md).

## ⚠ Security: sandboxed by default

`WebContainer.boot()` runs the container in an `<iframe sandbox="allow-scripts">` — deliberately without `allow-same-origin`, so the browser forces the iframe into a unique **opaque origin**. Every script (including transitively-installed npm packages and `postinstall` hooks) runs there, and **cannot**:

- Read `document.cookie`, `localStorage`, `sessionStorage`, `indexedDB`.
- Call `fetch()` as your origin or reach your backend with your credentials.
- Read or modify the host page's DOM.
- Reach into the host's `WebContainer` instance via globals.

Every fs/spawn/mount call flows over `postMessage` RPC; the returned proxy implements the same public surface as the same-realm class (tsc-enforced). The default CSP for the guest is `connect-src` limited to your origin and the npm registry — tighten or widen it via `WebContainer.bootIsolated({ connectSrc: [...] })`. Full design + extension guide: [`docs/isolation.md`](docs/isolation.md).

### Opting out: same-realm

For fully trusted code where you need the lowest latency or direct host-page integration, run in the host page's realm:

```ts
const container = await WebContainer.boot({ isolation: 'same-realm' });
```

In same-realm mode the "container" naming is misleading: guest code is evaluated with `new Function(...)` in **your page's JavaScript realm** — it *can* do everything listed above. Only opt out for code you fully trust.

On Node (no DOM), `boot()` always runs same-realm — there is no web isolation boundary to enforce there.

Limits of the default isolated mode: WebSocket upgrades on preview URLs are not forwarded into the sandbox, `reloadPreview()` is a no-op, and `setShellExecutor()` / `connectEthereumProvider()` exist only in same-realm mode. `getPersistence()`, `setPreviewScript()` and `fs.watch()` work in both modes. Details: [`docs/isolation.md`](docs/isolation.md#what-differs-from-same-realm).

The `Cross-Origin-Embedder-Policy` / `Cross-Origin-Opener-Policy` headers below enable cross-origin *isolation* for features like `SharedArrayBuffer`; they are orthogonal to the guest-isolation boundary above.

## Features

- **Virtual Filesystem** — Inode-based VFS with full POSIX-like operations, symlinks, file watching
- **Process Management** — Spawn processes, pipes, signals, environment variables
- **Shell** — Bash-like shell with pipes, redirects, `&&`/`||`, variable expansion, globs
- **Node.js Runtime** — CommonJS `require()`, ES modules, built-in module polyfills (`fs`, `path`, `http`, `os`, `util`, etc.)
- **npm Support** — `npm install`, `npm run`, `npx` with registry fetching and dependency resolution (long-tail `require()`: of the packages real Node itself loads, ~98% load here; ~57–64% raw, where Node scores 48% — see [Compatibility](#compatibility))
- **Networking** — Service Worker HTTP intercept for in-container dev servers (browser) or real `http.Server` (Node)
- **Terminal Integration** — xterm.js adapter with ANSI passthrough and resize propagation
- **Persistence** — Save/restore VFS state via IndexedDB or OPFS
- **Server-resident mode** — Run the kernel on Node and drive it from a browser tab over WebSocket. See [`packages/webcontainer/NODE.md`](packages/webcontainer/NODE.md) and the worked example at [`examples/server-resident-container/`](examples/server-resident-container/).
- **Small footprint** — WASM kernel ~175KB gzipped (457KB raw)

## Compatibility

An **honest, tiered** scoreboard — capabilities graded by claim strength,
not marketing. Full per-framework and per-API detail, with the test behind
each claim: **[`docs/CAPABILITY-MATRIX.md`](docs/CAPABILITY-MATRIX.md)**.

| Area | Status |
| ---- | ------ |
| Public API (`boot`/`mount`/`fs`/`spawn`/`export`/`on`/`teardown`) | ✓ core surface proven in the default test suite |
| Vite + **Next.js** (pages, app router, `/api`, HMR) | ✓ asserted in the default suite, real Chromium |
| SvelteKit / Astro / Remix / Qwik / Nuxt | ◐ opt-in (`WC_RUN_BROWSER_BOOT=1`), gated 5× — dev boot, build, build-served and isolated serve green for all five; dev HMR green for SvelteKit / Astro / Remix; **Qwik & Nuxt dev HMR parked** (edit lands, page never updates) |
| Vite 8 (rolldown) | ✗ measured red, opt-in, not gated — the rolldown wasi binding now loads, but its threaded pool blocks on `Atomics.wait` on the main thread, so the dev server never starts (P33, 2026-08-19) |
| npm `require()` over the long tail | ~ Measured 2026-12-13 on a stratified 2,000-package sample of the 32,113 hydrated packages in rank 1–100,000, paired with real Node on the same files: **97.9% ± 0.9pp of the packages Node itself loads also load here** (94.1% at the start of the round, 97.4% before the P35 DOM-globals change; 99.3% with the harness's exclusion lists bypassed). On a second sample drawn with a new seed and not used to choose any fix: 97.2% → 97.7% ± 1.1pp (99.6% with the lists bypassed). **Raw: 63.5% ± 2.7pp** of packages probed, 56.8% counting harness skips as failures — real Node scores **48.4%** raw on the same corpus, so raw is not a parity number, and this runtime exceeds it by leniency, not fidelity. Earlier unpaired sweeps: 55% @ 8k, 43% @ 100k. "Pass" = `require()` returned without throwing, not "runs correctly". The same figures and their caveats: [`docs/CAPABILITY-MATRIX.md`](docs/CAPABILITY-MATRIX.md) §5 |
| Isolation | ✓ **sandboxed by default** — `boot()` runs in an opaque-origin iframe (no host cookies/storage/DOM); `isolation: 'same-realm'` is the explicit opt-out |
| Real OS threads | ◐ `worker_threads` eval-mode workers run on real threads by default (cross-origin-isolated pages); filename-mode workers stay cooperative; real-thread `fork()` is opt-in (`WC_REAL_FORK=1`) |
| Native `.node` modules | ✗ native binaries never load — napi-rs **wasm32-wasi** fallbacks do load (incl. >8MB bindings, async pre-load) |
| Binary snapshots | ✓ `mount(Uint8Array)` and `export(path, { format: 'binary' })` speak StackBlitz's real `@webcontainer/snapshot` wire format, in both boot modes (`snapshot-interchange.test.ts`, `parity-isolation-bridge.test.ts`) |
| `auth.*` | ~ self-hosted `auth` is a no-op stub — there is no StackBlitz OAuth peer to authenticate against |

Legend: ✓ default-suite proven · ◐ opt-in / Playwright-gated · ~ partial / diverges · ✗ broken or unimplemented · ⚠ security caveat.

## Quick Start

```bash
npm install @dyspel/webcontainer
```

```ts
import { WebContainer } from '@dyspel/webcontainer';

// Boot the container (one per page)
const container = await WebContainer.boot();

// Mount files
await container.mount({
  'index.js': {
    file: { contents: 'console.log("Hello from WebContainer!")' },
  },
});

// Run code
const process = await container.spawn('node', ['index.js']);

// Read output
const reader = process.output.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  console.log(value); // "Hello from WebContainer!"
}
```

## Requirements

Your page must be served with cross-origin isolation headers:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

## Demos

Start the terminal demo with one command:

```bash
./start.sh --build
```

| Demo | URL | Description |
|------|-----|-------------|
| Bash Terminal | http://localhost:5210 | Interactive `jsh` shell with git support |

```bash
./start.sh              # Start the demo
./start.sh --build      # Rebuild the package first
```

### Bash Terminal (`demo/bash/`)

Standalone shell with `node`, `npm`, `git`, and 20+ builtins.

### Reference demos (`demo/reference/`)

The `demo/reference/` directory ships ~25 single-page examples covering kernel
features, dev-server boots, and addon integrations. Each runs through
Vite on port 5199:

```bash
cd demo/reference
npm install
npm run start:terminal          # xterm.js + jsh + git demo
npm run start:vite-hmr          # Vite + React HMR end-to-end
npm run start:integrated        # fs + jimp + pg-via-relay in one tab
npm run start:realapp           # Vite + React + react-router + zod
npm run start:redswan-preview   # production-scale React app preview
# …or just `npm start` for the landing page listing every demo
```

The landing page at `http://localhost:5199/` groups demos by subsystem
(framework boots, Vite templates, real apps, kernel features, parity).

### Host integration hooks

Extensions beyond the `@webcontainer/api` surface, for hosts that run tools
or agents inside the container:

| Hook | What it does |
|---|---|
| `git` built-in | isomorphic-git CLI for `git init/clone/push/pull` (`worker/builtins/git.ts`) — `container.spawn('git', […])` just works |
| `container.setShellExecutor(fn)` | a command the kernel's minimal shell does not implement (`ls`, `grep`, …) is handed to a host callback, which decides what to run: a sandbox, a mock, or a refusal |
| `createFetchIpcBridge(container, { allowedHosts })` | guest code that cannot open a socket writes a request file under `.fetch-ipc/`; the host performs the fetch for allow-listed hosts and writes the response back |
| `node:sqlite` | `DatabaseSync` / `StatementSync` over sql.js (`worker/builtins/sqlite.ts`); needs `sql.js` in the guest's `node_modules`, `:memory:` databases only |

## Testing

```bash
# In bash demo (http://localhost:5210):
node test-tools.mjs      # 24 basic tool tests
node test-agentic.js      # 35 full agentic workflow tests
```

| Category | Tests |
|----------|-------|
| Write, Read, Edit | 6 |
| Glob, Grep | 4 |
| Bash (echo, ls, pwd, cat, spawn, node -e) | 6 |
| Git (init, status, add, commit, log, rev-parse) | 7 |
| fs/promises, Process, Crypto, Path | 8 |
| Multi-file workflow (scaffold → execute → git commit) | 4 |
| **Total** | **35/35 passing** |

## Examples

| Example | Description |
|---------|-------------|
| [`basic-playground`](examples/basic-playground/) | Editor + terminal + iframe preview |
| [`full-ide`](examples/full-ide/) | File tree, tabbed editor, multiple terminals |
| [`server-resident-container`](examples/server-resident-container/) | The kernel on Node, driven from a thin browser tab over WebSocket |

The first two install the package from npm and run with `npm install && npm run dev` in their directory. The third has its own [README](examples/server-resident-container/README.md).

**basic-playground**: `index.js` edited on the left, run with Node inside the container, and its HTTP server shown in the preview.

![basic-playground: an editor, a terminal and a live preview of the server running in the container](examples/basic-playground/screenshot.png)

**full-ide**: a file tree read from the container's filesystem, a tabbed editor, and a terminal running `npm install` and `npm start`.

![full-ide: file explorer, tabbed editor and a terminal running npm start in the container](examples/full-ide/screenshot.png)

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│                      Host Application                      │
│                                                            │
│  ┌──────────────────────────────────────────────────────┐  │
│  │        @dyspel/webcontainer  (TypeScript API)        │  │
│  │     WebContainer.boot() / .fs / .spawn() / .on()     │  │
│  └─────────┬────────────────────┬───────────────────────┘  │
│            │                    │                          │
│  ┌─────────▼────────┐  ┌────────▼───────┐  ┌────────────┐  │
│  │  Service Worker  │  │  Main Thread   │  │  Workers   │  │
│  │ (HTTP intercept) │  │ (Orchestrator) │  │(processes) │  │
│  └─────────┬────────┘  └────────┬───────┘  └──────┬─────┘  │
│            │                    │                 │        │
│  ┌─────────▼────────────────────▼─────────────────▼─────┐  │
│  │             WASM Kernel  (Rust → wasm32)             │  │
│  │     [VFS] [Process] [Shell] [Network] [Package]      │  │
│  └──────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘
```

- **VFS** lives in WASM linear memory; workers access via main-thread RPC
- **Processes** run in Web Workers using the browser's JS engine
- **Service Worker** intercepts HTTP to route to in-container servers
- **No SharedArrayBuffer required** — works with `postMessage` baseline

## API Overview

### WebContainer

```ts
const container = await WebContainer.boot(options?);
container.fs          // FileSystemAPI
container.workdir     // string
container.mount(tree, options?)
container.spawn(command, args?, options?)
container.export(path?, options?)
container.on(event, listener)
container.teardown()
container.getPersistence(options?)
```

### FileSystemAPI

```ts
container.fs.readFile(path, encoding?)
container.fs.writeFile(path, data, options?)
container.fs.readdir(path, options?)
container.fs.mkdir(path, options?)
container.fs.rm(path, options?)
container.fs.rename(oldPath, newPath)
container.fs.watch(path, listener)
```

### Process

```ts
const proc = await container.spawn('node', ['app.js']);
proc.output   // ReadableStream<string>
proc.input    // WritableStream<string>
proc.exit     // Promise<number>
proc.kill()
proc.resize({ cols, rows })
```

### Terminal

```ts
import { attachTerminal } from '@dyspel/webcontainer';

const proc = await container.spawn('jsh');
const attachment = attachTerminal(xtermInstance, proc);
// attachment.dispose() to detach
```

### Persistence

```ts
const persistence = container.getPersistence({ backend: 'indexeddb' });
await persistence.saveSnapshot();
await persistence.restoreSnapshot();
```

Full API reference: [docs/API.md](docs/API.md)

## Migrating from @webcontainer/api

Change your import and package dependency:

```diff
- import { WebContainer } from '@webcontainer/api';
+ import { WebContainer } from '@dyspel/webcontainer';
```

The API is compatible. See [docs/MIGRATION.md](docs/MIGRATION.md) for details.

## Project Structure

```
├── start.sh               # Launch script for the bash demo
├── crates/
│   ├── kernel/            # WASM entry point, wasm_bindgen exports
│   ├── vfs/               # Inode-based virtual filesystem
│   ├── shell/             # Lexer → Parser → AST → Executor (20+ builtins)
│   ├── network/           # Virtual TCP, port registry, HTTP routing
│   ├── package/           # npm resolver, CDN fetcher, installer
│   └── node-compat/       # Node.js built-in module polyfills
├── packages/webcontainer/ # npm package (@dyspel/webcontainer)
│   ├── src/               # Host layer (WebContainer, WorkerManager)
│   └── worker/builtins/   # fs, child_process, stream, events, git, etc.
├── demo/
│   ├── bash/              # Bash terminal demo (public/test-*.js: E2E suites)
│   └── reference/         # Single-page demos, browser test pages, playground
├── examples/              # Example applications
└── docs/                  # API reference, capability matrix, isolation, migration
```

## Building from Source

### Prerequisites

- Rust nightly with `wasm32-unknown-unknown` target
- `wasm-bindgen-cli`
- Node.js >= 18

### Build

```bash
# Full build (WASM + TypeScript)
bash scripts/build.sh

# WASM only
bash scripts/build-wasm.sh

# TypeScript only
bash scripts/build-ts.sh
```

### Test

```bash
# All tests
bash scripts/test.sh

# Rust only
cargo test --workspace

# TypeScript type check
cd packages/webcontainer && npx tsc --noEmit
```

## Known Limitations

Things that genuinely can't run in a browser sandbox without a server tunnel:

| Area | What | Why |
|------|------|-----|
| `net.createConnection` to external hosts | `ECONNREFUSED` **unless a relay is configured** — set `WC_TLS_RELAY_URL` to a TCP-over-WebSocket relay and external connections are piped through it (`WC_NET_RELAY_LOCAL=1` also routes loopback through it, for tests) | No raw TCP from the browser. Loopback (`net.createServer` + `net.connect` inside the container) works without a relay. You host the relay yourself. |
| `tls.connect` | Works **through a relay** (`WC_TLS_RELAY_URL`; `tests/tls-relay-roundtrip.test.ts`). Without one it throws an error telling you to configure it. The full `tls` API surface exists, so DB drivers load. | No raw TLS sockets in the browser. For plain HTTPS, `fetch()` needs no relay. |
| `http2` | `createServer`, `connect` throw | No HTTP/2 frame-level access from JS. Regular `http.createServer()` works. |
| `dns.lookup` / `dns.resolve*` | `lookup` resolves loopback names (`localhost` → 127.0.0.1) and returns `ENOTFOUND` for anything else; `resolve*` fail with `ENOTIMPL` | Browser has no DNS API. Domain resolution happens implicitly via `fetch` (or the relay). |
| `dgram` (UDP) | API stub: `createSocket` / `bind` / `send` / `close` succeed, but **sent data is silently dropped** and nothing is ever received | No UDP primitive in the browser. The stub only lets modules that hold an optional UDP reference (metrics agents etc.) load. |
| `cluster` | Not polyfilled | No multi-process model. Use `worker_threads` (real OS threads, see below), or real-thread `child_process.fork()` (`WC_REAL_FORK=1`), for parallel CPU-bound work. |
| `crypto.createPrivateKey` / `createPublicKey` / `sign` / `verify` | **RSA only**: PEM keys, PKCS#1 v1.5 signatures (sha256 default) — enough for JWT/JWS `RS*`. EC / Ed25519 keys and other padding modes are not implemented | Pure-JS, not constant-time: fine for compatibility, not for protecting real secrets. Use `crypto.webcrypto.subtle` for anything sensitive or non-RSA. |
| `worker_threads` | Real OS threads (default), with cooperative-emulation fallback | `new Worker(source, { eval: true })` spawns a real Web Worker (browser, requires cross-origin-isolated context) or `node:worker_threads` Worker (Node) — SAB transfer works, cross-thread `Atomics.wait/notify` works, CPU-bound work runs in parallel. `WC_REAL_THREADS=0` forces cooperative emulation for hosts that need it. Filename-mode workers (`new Worker('./file.js')` without `eval`) stay cooperative — the kernel doesn't replicate the parent's VFS / require pipeline inside a real Worker realm. |
| WebSocket from iframe → in-container server | Works via Service Worker relay: iframe-side `new WebSocket(...)` is shimmed by the SW HTML prelude and funnels `ws-open` / `ws-send` / `ws-close` through `mainPort` into `NetworkBridge.dispatchUpgrade()`. Vite HMR (`/_container/<port>/` paths) round-trips without code changes in the guest. Same-origin only — external WS hosts fall through to the platform `WebSocket`. Verified by `tests/sw-bridge-ws-upgrade.test.ts` (7 cases) and `tests/ws-shim-relay-integration.test.ts` (8 cases, full relay round-trip). |
| MetaMask / EIP-1193 from guest dapp → host window.ethereum | Works via Service Worker relay + trust-policy gate. Iframe-side `window.ethereum` shim (installed in the SW HTML prelude alongside the WS shim) posts every `ethereum.request(...)` to `sw.controller`; SW relays to `mainPort`; `ServiceWorkerBridge` invokes the host-registered handler. Wire via `container.connectEthereumProvider({ provider: window.ethereum, approve: (req) => showSigningModal(req) })`. The bundled `createSafeEthHandler` policy: SAFE_ETH_METHODS (24 read-only methods — chainId, call, balances, logs, ...) relay transparently; SIGNING_ETH_METHODS (14 methods — sendTransaction, personal_sign, signTypedData*, wallet_*) require the `approve` callback to resolve `true` before reaching the upstream provider; unknown methods default-deny with code 4200; eth_accounts returns a preview address by default (opt-in to real via `exposeRealAccount: true`). The guest cannot bypass the gate — opaque-origin iframe + sandbox=allow-scripts (no allow-same-origin) + connect-src CSP block direct routes. Verified by `tests/sw-bridge-eth-request.test.ts` (7 cases), `tests/eip1193-policy.test.ts` (11 cases), `tests/eth-shim-relay-integration.test.ts` (8 cases, full relay round-trip). |
| `child_process.fork()` — real worker_threads | Opt-in via `WC_REAL_FORK=1`. When enabled AND a real-worker spawner is registered (Phase-6 default in Node + COI browsers), fork() routes through a fresh OS thread instead of cooperative emulation. Child gets an isolated JS realm; parent+child run on separate cores in parallel (CPU-bound work overlap, matches Phase-6 parallelism bar). IPC envelopes route `process.send` / `process.on('message')` / signals / disconnect / stdout / stderr over `Worker.postMessage`. First-cut limitation: child realm has no fs/require (documented in `worker/builtins/child_process-real.md`; `require('fs')` throws `[wc:phase12]` with a clear remediation message). Default stays cooperative for backward-compat. Verified by `tests/fork-ipc-real-thread.test.ts` (10 cases) and `tests/fork-ipc.test.ts` (6 cooperative cases) — both green. |
| TypeScript / JSX / TSX (require-time) | Fully wired: pre-walk during `container.spawn` ensures every reachable .ts/.tsx/.jsx file is transformed by esbuild-wasm + cached before the kernel's sync `require()` runs. `worker/phase11-prewalk.ts` walks the import graph at executeScript entry; `worker/node-runtime.ts:1247` consults the cache + registers source maps with the stack mapper at `worker/phase11-stack-mapper.ts`. Verified by `tests/phase11-ts-passthrough-repro.test.ts` (RED→GREEN: TS+TSX execute), `tests/phase11-ts-kernel-roundtrip.test.ts` (multi-file/TSX/const-enum/`import type` cases), `tests/phase11-esbuild-cache.test.ts` (cache shape), `tests/esbuild-transform-ts-jsx.test.ts` (6-case matrix), `tests/phase11-fallback-perf.test.ts` (cold <200ms, hot <5ms, pre-walk <50ms, fallback semantics), `tests/phase11-sourcemap-stack.test.ts` (mapper unit). Guest-visible stack rewrite is the one deferred refinement. |
| `fs.symlink` / `readlink` | Real symlinks via the VFS when kernel RPC exposes `fs_symlink` / `fs_readlink`. Older kernels fall back to copy-on-symlink + EINVAL-on-readlink. | Both behaviours are safe but only the real-symlink path is link-aware. pnpm stores, `npm link`, and monorepo workspaces work with the real implementation (current default). |
| `fs.chmod` / `fs.chown` / `fs.link` / `fs.utimes` | Permissions, ownership and timestamps are not stored. `chmod` / `chown` check the path exists and throw `ENOENT` like Node; `utimes` is a no-op; `link` makes a **copy** (there are no hard links, so the two names do not share later writes) | POSIX metadata the VFS does not store. Safe for code that writes-then-stat-checks content; unsafe for code that enforces permissions or relies on link identity. |
| `child_process.execSync` | Works for shell builtins and utilities (`echo`, `ls`, `cat`, `grep`, …) via the synchronous WASM shell; **throws for `node` / `npm` / `npx`** | Those need the async runtime, and blocking on them would deadlock the single-threaded kernel. Use `execFile` / `spawn` + `await`. |
| Browser globals inside the guest | `window === globalThis` and a stub `document` are on the guest's global object. A module loaded the Node way that **asks** — `typeof window`, `typeof document`, and the other globals a browser has and Node lacks — is answered as Node answers, per module; a browser build (a file its package publishes only under `browser`) is not, and `exports` resolution still prefers a package's `browser` condition | **Narrowed 2026-12-13 (P35), not removed.** brotli, jQuery, `lottie-web`, `crc@0.2` and `@vkontakte/vk-bridge` now take their Node path — 5 of the 6 packages P34 named; of packages Node loads, 97.4% → 97.9% on that sample and 97.2% → 97.7% on a fresh one, no Node-loadable package lost on either. **Still different from Node:** a question put to the global object (`globalThis.document`, `global.window`) still finds the stub, so `@stitches/react` still fails; so does detection by `try { window } catch`, and code compiled at run time (`new Function`, `eval`). Unguarded use of a DOM global loads here and is a `ReferenceError` in Node — deliberate. `figlet@1.11` still resolves to its browser build (`exports` order, unchanged). `WC_DOM_GLOBALS=legacy` in a process's environment restores the old answer. |
| `AsyncLocalStorage` across `await` and timers | `run()` / `enterWith()` / `getStore()` work synchronously and through `.then()` callbacks; **the store is lost after a native `await`** inside an `async` function, and in `setTimeout` / `setInterval` callbacks (use `AsyncResource.bind`) | The engine exposes no async-context hook to user code; the polyfill wraps `Promise.prototype.then` only, and `await` on a native promise never calls a patched `then`. Request-scoped context (loggers, tracers, `next/headers`-style APIs) built on ALS will read `undefined` after the first `await` unless the framework re-enters the store. Asserted as a known gap in `tests/builtin-behaviour-differential.test.ts`. |
| `node` command-line options | `-e` / `-p` / `--eval` / `--print` and a script path work, with Node's `process.argv` / `execArgv`. **`-r` / `--require`, `--import`, `--loader`, `--env-file`, `-C` / `--conditions`, `--watch`, `--test` are refused** (`node: bad option`). Other node options are accepted and have no effect. `process.argv[0]` is `node`, not an absolute path. | Preloads, loader hooks, env files and custom conditions are not implemented; refusing them is deliberate — running `node -r dotenv/config app.js` without the preload would look like success. TypeScript needs no loader flag here: `.ts` entry points are transpiled natively. |
| `os.cpus()` | Reports **one** CPU | Deliberate: tools size worker pools from it and guest workers are cooperative unless real threads are enabled. A package that refuses to start below two CPUs will refuse. |
| Built-in module surface | 82% of Node 24's 1,204 built-in members exist (`tests/builtin-surface-census.test.ts`; the 212 missing are listed in `tests/fixtures/builtin-surface-missing.json`) | What is missing is mostly surface with nothing to put behind it here — `cluster`, DNS resolvers, crypto key / DH / X509 classes, `http2` settings, `inspector`, `child_process.execFileSync`. Missing members are absent rather than stubbed, so they fail at the call site. |

All other Node.js built-ins (`fs`, `path`, `stream`, `events`, `child_process`, `http`, `crypto` hashing/ciphers/random, `util`, `zlib` sync+async, `buffer`, `readline`, `net` loopback, `os`, `vm`, `url`, `querystring`, `assert`, `async_hooks`, `perf_hooks`, `timers`) are implemented.

## Supported Commands

| Command | Description |
|---------|-------------|
| `node` | Execute JS files or inline code (`-e`, `-p`) |
| `npm` | Package manager: `install` (supports `--ignore-scripts`), `ci`, `update`, `uninstall`, `run`, `start`, `test`, `list`, `outdated`, `prune`, `rebuild`, `dedupe`, `init`, `view`, `audit`, `version` |
| `npx` | Execute npm package binaries |
| `pnpm` | pnpm-compatible argv (install/add/remove/run/exec/dlx/…) — routed to the npm engine (no real content-addressed store) |
| `yarn` | yarn-compatible argv (install/add/remove/run/dlx/…) — routed to the npm engine (no yarn.lock integrity validation) |
| `jsh` / `sh` | Interactive shell |
| `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch` | File utilities |
| `echo`, `pwd`, `which`, `env`, `export`, `cd` | Shell builtins |
| `head`, `tail`, `grep` | Text utilities |
| `git` | Version control (via isomorphic-git) |

## Support the project

This project is free and MIT-licensed, and nothing in it is held back for supporters. If you have found the work useful and would like to help it continue, a donation is welcome. There is no obligation.

| Network | Address |
| --- | --- |
| Bitcoin | `bc1q6qyfdxsnlpn43sptg5llp9zx3a29rknsuz7t7e` |
| Ethereum and all EVM chains | `0xE24dC8945346E7B5abbb47E3A398364E421800e4` |
| Solana | `42jPGBgQWzWs4sArSAzVhsmL9zqZwWnTBRGEu3UWYXG2` |
| Ripple (XRP) | `rJd5Q3rd4MkX376MuU2M7RNzzdsvnRoRT5` |
| Tron | `TMaKZHEqDwAKFG2RKYqRKzJE1ykfd71sSR` |
| Monero | `45NbVYdW2AwXv8zw8G9chNXztpjtXkoJSVZ1TwwoAVbvXxxeeWqXAZR62o5AbX26k5Sg58c4BxQc4BiZzBU7mB9a5FN4GUX` |

## License

MIT
