# @dyspel/webcontainer

Open-source WebContainer runtime engine — run Node.js natively in the browser.

A drop-in replacement for [`@webcontainer/api`](https://webcontainers.io/) built with a Rust/WASM kernel. Provides a virtual filesystem, process management, shell, npm support, and Node.js compatibility — all running entirely in the browser with no backend server.

> **Drop-in on API *shape*, not on security posture.** Most code that
> targets `@webcontainer/api` ports unchanged. But unlike StackBlitz,
> `WebContainer.boot()` runs guest code in **your page's JavaScript
> realm** — it is *not* safe-by-default. Untrusted or AI-generated code
> must use `bootIsolated()` (opaque-origin iframe). See
> [Security](#-security-this-is-not-a-sandbox) below and the honest
> [compatibility scoreboard](docs/PARITY.md).

## ⚠ Security: this is NOT a sandbox

Despite the "container" naming, this runtime **does not isolate guest code from your host page**. Every script (including transitively-installed npm packages) is evaluated with `new Function(...)` in the **same JavaScript realm as the page that booted the container**. Guest code can therefore:

- Read `document.cookie`, `localStorage`, `sessionStorage`, `indexedDB`.
- Call `fetch()` as your origin — including authenticated requests to your own backend.
- Read and modify the host page's DOM.
- Register Service Worker handlers that outlive the container.
- Reach into the `WebContainer` instance via globals.

**Only run code you fully trust.** In particular, `npm install` runs third-party code with full host-origin privileges, including `postinstall` hooks.

### Opt-in iframe isolation

For untrusted code (AI-generated, user-pasted, arbitrary npm), boot the runtime in a sandboxed iframe — this is the only isolation boundary the web actually provides:

```ts
import { WebContainer } from '@dyspel/webcontainer';
// Bundle and import the runtime-host entry so the iframe can eval it.
// See examples/isolation-boot for a one-file Vite recipe.
import runtimeSource from './dist/runtime-host.js?raw';

const container = await WebContainer.bootIsolated({ runtimeSource });
await container.mount({ 'index.js': { file: { contents: 'console.log(1)' } } });
const proc = await container.spawn('node', ['index.js']);
```

`bootIsolated` creates an `<iframe sandbox="allow-scripts">` — deliberately without `allow-same-origin`, so the browser forces the iframe into a unique opaque origin. Guest code there cannot reach host cookies, localStorage, indexedDB, or the DOM. Every fs/spawn/mount call flows over `postMessage`.

Limits in isolation mode: `getPersistence()`, `setPreviewScript()`, and `fs.watch()` throw — they rely on host-page state the sandbox can't reach.

Full design + extension guide: [`docs/isolation.md`](docs/isolation.md).

The `Cross-Origin-Embedder-Policy` / `Cross-Origin-Opener-Policy` headers below enable cross-origin *isolation* for features like `SharedArrayBuffer`; they do **not** isolate guest code from your page.

## Features

- **Virtual Filesystem** — Inode-based VFS with full POSIX-like operations, symlinks, file watching
- **Process Management** — Spawn processes, pipes, signals, environment variables
- **Shell** — Bash-like shell with pipes, redirects, `&&`/`||`, variable expansion, globs
- **Node.js Runtime** — CommonJS `require()`, ES modules, built-in module polyfills (`fs`, `path`, `http`, `os`, `util`, etc.)
- **npm Support** — `npm install`, `npm run`, `npx` with registry fetching and dependency resolution (long-tail `require()` parity is ~43–57% at scale — see [Compatibility](#compatibility))
- **Networking** — Service Worker HTTP intercept for in-container dev servers (browser) or real `http.Server` (Node)
- **Terminal Integration** — xterm.js adapter with ANSI passthrough and resize propagation
- **Persistence** — Save/restore VFS state via IndexedDB or OPFS
- **Server-resident mode** — Run the kernel on Node and drive it from a browser tab over WebSocket. See [`packages/webcontainer/NODE.md`](packages/webcontainer/NODE.md) and the worked example at [`examples/server-resident-container/`](examples/server-resident-container/).
- **Small footprint** — WASM kernel ~370KB gzipped

## Compatibility

An **honest, tiered** scoreboard — capabilities graded by claim strength,
not marketing. Full per-framework / per-API detail, each linked to the
test that proves it: **[`docs/PARITY.md`](docs/PARITY.md)**.

| Area | Status |
| ---- | ------ |
| Public API (`boot`/`mount`/`fs`/`spawn`/`export`/`on`/`teardown`) | ✓ core surface proven in the default test suite |
| Vite + **Next.js** (pages, app router, `/api`, HMR) | ✓ asserted in the default suite, real Chromium |
| SvelteKit / Astro / Remix / Qwik / Nuxt | ◐ / ✗ opt-in only — **Astro & Remix HMR broken, Qwik dev-boot broken, Nuxt HMR unproven** |
| npm `require()` over the long tail | ~ **43–57% raw** at scale (55% @ 8k, 43% @ 100k); "pass" = imports without throwing, not "runs correctly" |
| Isolation | ⚠ **opt-in, not default** — `boot()` is same-realm; `bootIsolated()` for untrusted code |
| Real OS threads / native `.node` modules | ✗ cooperative for `require()`-based workers; native binaries never load |
| `auth.*` / binary snapshots | ~ self-hosted `auth` is a no-op stub; binary-snapshot interchange unsupported (throws) |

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

Start all demos with one command:

```bash
./start.sh --build --sync
```

| Demo | URL | Description |
|------|-----|-------------|
| Claude Code CLI | http://localhost:5200 | Full cc-wasm CLI with Ink TUI, tool use, OAuth pool |
| Bash Terminal | http://localhost:5210 | Interactive `jsh` shell with git support |

```bash
./start.sh              # Start both demos
./start.sh --ccwasm     # Claude Code CLI only
./start.sh --bash       # Bash terminal only
./start.sh --build      # Rebuild first
./start.sh --sync       # Sync OAuth credentials from ~/.claude/
```

### Claude Code CLI (`demo-ccwasm/`)

Runs the full Claude Code v1.0.0-wasm with:
- Ink TUI (logo, prompt, status bar, streaming responses)
- All tools: Read, Write, Edit, Glob, Grep, Bash, Git
- OAuth credential pool with auto-refresh
- API proxy (Anthropic, platform.claude.com)
- Two auth modes: API Key or Credential Pool

### Bash Terminal (`demo-bash/`)

Standalone shell with `node`, `npm`, `git`, and 20+ builtins.

### Reference demos (`demo/`)

The `demo/` directory ships ~25 single-page examples covering kernel
features, dev-server boots, and addon integrations. Each runs through
Vite on port 5199:

```bash
cd demo
npm install
npm run start:terminal          # xterm.js + jsh + git + forge demo
npm run start:vite-hmr          # Vite + React HMR end-to-end
npm run start:integrated        # fs + jimp + pg-via-relay in one tab
npm run start:realapp           # Vite + React + react-router + zod
npm run start:redswan-preview   # production-scale React app preview
npm run start:teleport-mirror   # cross-stack StackBlitz mirror
# …or just `npm start` for the landing page listing every demo
```

The landing page at `http://localhost:5199/` groups demos by subsystem
(framework boots, Vite templates, real apps, kernel features, parity).

### Integrating cc-wasm / foundry-webc / git-webc

Three Dyspel-built addons compose on top of the kernel:

| Addon | What it does | Install |
|---|---|---|
| **git-webc** | isomorphic-git CLI for `git init/clone/push/pull` | shipped as a kernel built-in (`worker/builtins/git.ts`) — `container.spawn('git', […])` just works |
| **foundry-webc** | `forge` / `anvil` / `cast` (revm-WASM EVM) | tarball vendored at `packages/webcontainer/assets/foundry/forge-lite.tgz`; install via `file:` dep + serve `foundry_evm_bg.wasm` from `/public/` |
| **cc-wasm** | Claude Code CLI under the kernel | needs `node:sqlite` alias (shipped: `worker/builtins/sqlite.ts`), the host-side `ShellExecutor` hook (`container.setShellExecutor`), and the filesystem fetch-IPC bridge (`createFetchIpcBridge`) — full integration recipe in [`docs/cc-wasm-install.md`](docs/cc-wasm-install.md) |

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
| [`ai-sandbox`](examples/ai-sandbox/) | Headless code execution for AI assistants |
| [`full-ide`](examples/full-ide/) | File tree, tabbed editor, multiple terminals |

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│                    Host Application                       │
│  ┌────────────────────────────────────────────────────┐  │
│  │       @dyspel/webcontainer  (TypeScript API)       │  │
│  │  WebContainer.boot() / .fs / .spawn() / .on()     │  │
│  └──────────┬──────────────────┬──────────────────┘   │  │
│             │                  │                       │  │
│  ┌──────────▼──────┐  ┌───────▼────────┐  ┌────────┐ │  │
│  │ Service Worker  │  │  Main Thread   │  │Workers │ │  │
│  │ (HTTP intercept)│  │ (Orchestrator) │  │(procs) │ │  │
│  └────────┬────────┘  └───────┬────────┘  └───┬────┘ │  │
│           │                   │                │      │  │
│  ┌────────▼───────────────────▼────────────────▼────┐ │  │
│  │            WASM Kernel  (Rust → wasm32)           │ │  │
│  │  [VFS] [Process] [Shell] [Network] [Package]      │ │  │
│  └───────────────────────────────────────────────────┘ │  │
└──────────────────────────────────────────────────────────┘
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
├── start.sh               # Launch script for all demos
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
├── demo-ccwasm/           # Claude Code CLI demo
│   ├── vite.config.js     # Credential pool + API proxy
│   └── public/bootstrap.mjs
├── demo-bash/             # Bash terminal demo
│   └── public/test-*.js   # E2E test suites
├── examples/              # Example applications
└── docs/                  # API docs and migration guide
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
| `net.createConnection` to external hosts | Returns `ECONNREFUSED: external TCP not supported` | No raw TCP from the browser. Loopback (`net.createServer` + `net.connect` inside the container) does work. |
| `tls.connect` | Throws `TLS not supported` | No raw TLS sockets. Use `fetch()` for HTTPS, which the browser handles transparently. |
| `http2` | `createServer`, `connect` throw | No HTTP/2 frame-level access from JS. Regular `http.createServer()` works. |
| `dns.resolve` / `dns.lookup` | Rejects with "not supported" | Browser has no DNS API. Domain resolution happens implicitly via `fetch`. |
| `dgram` (UDP) | Not polyfilled | No UDP primitive in the browser. |
| `cluster` | Not polyfilled | No `fork()` primitive. Use `worker_threads` (real OS threads, see below) for parallel CPU-bound work. |
| `crypto.createPrivateKey` / `createPublicKey` / `crypto.sign` | Throw with pointer to `crypto.webcrypto.subtle` | Node's sync key parsing requires ASN.1/PEM decode + OpenSSL-backed sign. WebCrypto (async) covers the same ground. |
| `worker_threads` | Real OS threads (default), with cooperative-emulation fallback | `new Worker(source, { eval: true })` spawns a real Web Worker (browser, requires cross-origin-isolated context) or `node:worker_threads` Worker (Node) — SAB transfer works, cross-thread `Atomics.wait/notify` works, CPU-bound work runs in parallel. `WC_REAL_THREADS=0` forces cooperative emulation for hosts that need it. Filename-mode workers (`new Worker('./file.js')` without `eval`) stay cooperative — the kernel doesn't replicate the parent's VFS / require pipeline inside a real Worker realm. |
| WebSocket from iframe → in-container server | Works via Service Worker relay: iframe-side `new WebSocket(...)` is shimmed by the SW HTML prelude and funnels `ws-open` / `ws-send` / `ws-close` through `mainPort` into `NetworkBridge.dispatchUpgrade()`. Vite HMR (`/_container/<port>/` paths) round-trips without code changes in the guest. Same-origin only — external WS hosts fall through to the platform `WebSocket`. Verified by `tests/sw-bridge-ws-upgrade.test.ts` (7 cases) and `tests/ws-shim-relay-integration.test.ts` (8 cases, full relay round-trip). |
| MetaMask / EIP-1193 from guest dapp → host window.ethereum | Works via Service Worker relay + trust-policy gate. Iframe-side `window.ethereum` shim (installed in the SW HTML prelude alongside the WS shim) posts every `ethereum.request(...)` to `sw.controller`; SW relays to `mainPort`; `ServiceWorkerBridge` invokes the host-registered handler. Wire via `container.connectEthereumProvider({ provider: window.ethereum, approve: (req) => showSigningModal(req) })`. The bundled `createSafeEthHandler` policy: SAFE_ETH_METHODS (24 read-only methods — chainId, call, balances, logs, ...) relay transparently; SIGNING_ETH_METHODS (14 methods — sendTransaction, personal_sign, signTypedData*, wallet_*) require the `approve` callback to resolve `true` before reaching the upstream provider; unknown methods default-deny with code 4200; eth_accounts returns a preview address by default (opt-in to real via `exposeRealAccount: true`). The guest cannot bypass the gate — opaque-origin iframe + sandbox=allow-scripts (no allow-same-origin) + connect-src CSP block direct routes. Verified by `tests/sw-bridge-eth-request.test.ts` (7 cases), `tests/eip1193-policy.test.ts` (11 cases), `tests/eth-shim-relay-integration.test.ts` (8 cases, full relay round-trip). |
| `child_process.fork()` — real worker_threads | Opt-in via `WC_REAL_FORK=1`. When enabled AND a real-worker spawner is registered (Phase-6 default in Node + COI browsers), fork() routes through a fresh OS thread instead of cooperative emulation. Child gets an isolated JS realm; parent+child run on separate cores in parallel (CPU-bound work overlap, matches Phase-6 parallelism bar). IPC envelopes route `process.send` / `process.on('message')` / signals / disconnect / stdout / stderr over `Worker.postMessage`. First-cut limitation: child realm has no fs/require (documented in `worker/builtins/child_process-real.md`; `require('fs')` throws `[wc:phase12]` with a clear remediation message). Default stays cooperative for backward-compat. Verified by `tests/fork-ipc-real-thread.test.ts` (10 cases) and `tests/fork-ipc.test.ts` (6 cooperative cases) — both green. |
| TypeScript / JSX / TSX (require-time) | Fully wired: pre-walk during `container.spawn` ensures every reachable .ts/.tsx/.jsx file is transformed by esbuild-wasm + cached before the kernel's sync `require()` runs. `worker/phase11-prewalk.ts` walks the import graph at executeScript entry; `worker/node-runtime.ts:1247` consults the cache + registers source maps with the stack mapper at `worker/phase11-stack-mapper.ts`. Verified by `tests/phase11-ts-passthrough-repro.test.ts` (RED→GREEN: TS+TSX execute), `tests/phase11-ts-kernel-roundtrip.test.ts` (multi-file/TSX/const-enum/`import type` cases), `tests/phase11-esbuild-cache.test.ts` (cache shape), `tests/esbuild-transform-ts-jsx.test.ts` (6-case matrix), `tests/phase11-fallback-perf.test.ts` (cold <200ms, hot <5ms, pre-walk <50ms, fallback semantics), `tests/phase11-sourcemap-stack.test.ts` (mapper unit). Guest-visible stack rewrite is the one deferred refinement. |
| `fs.symlink` / `readlink` | Real symlinks via the VFS when kernel RPC exposes `fs_symlink` / `fs_readlink`. Older kernels fall back to copy-on-symlink + EINVAL-on-readlink. | Both behaviours are safe but only the real-symlink path is link-aware. pnpm stores, `npm link`, and monorepo workspaces work with the real implementation (current default). |
| `fs.chmod` / `fs.link` / `fs.utimes` | No-op (resolves without error) | POSIX metadata the VFS does not store. Safe for code that writes-then-stat-checks content; unsafe for code that enforces permissions. |
| `child_process.execSync` | Throws | Requires blocking the main thread, which would deadlock the single-threaded kernel. Use `execFile` / `spawn` + `await`. |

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

## License

MIT
