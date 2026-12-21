# @dyspel/webcontainer

[![npm version](https://img.shields.io/npm/v/@dyspel/webcontainer/next?label=npm)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![downloads](https://img.shields.io/npm/dm/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![license](https://img.shields.io/npm/l/@dyspel/webcontainer)](LICENSE)
[![types included](https://img.shields.io/npm/types/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![unpacked size](https://img.shields.io/npm/unpacked-size/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer?activeTab=code)

An open-source runtime that runs Node.js natively in the browser, compatible with the [`@webcontainer/api`](https://webcontainers.io/) interface and built on a Rust/WASM kernel.

This is an independent project. It is not affiliated with, endorsed by or supported by StackBlitz, the makers of WebContainers and `@webcontainer/api`.

Most code written for `@webcontainer/api` ports unchanged. What works and what does not, with the test behind each claim, is in the [capability matrix](docs/CAPABILITY-MATRIX.md).

## ⚠ Security: sandboxed by default

`WebContainer.boot()` runs the container in an `<iframe sandbox="allow-scripts">` with an opaque origin. Guest code, including installed npm packages and their `postinstall` scripts, cannot read your page's cookies, storage or DOM, cannot call `fetch()` as your origin, and cannot reach the host's `WebContainer` instance. Its network access is limited by CSP to your origin and the npm registry; change that with `WebContainer.bootIsolated({ connectSrc: [...] })`.

To run trusted code in the host page's realm instead:

```ts
const container = await WebContainer.boot({ isolation: 'same-realm' });
```

Same-realm guest code runs in your page's JavaScript realm and can do everything listed above, so use it only for code you fully trust. On Node, `boot()` is always same-realm.

A few features differ between the two modes: [`docs/isolation.md`](docs/isolation.md#what-differs-from-same-realm).

## Features

- **Virtual filesystem**: inode-based, with symlinks and file watching
- **Processes**: spawn, pipes, signals, environment variables
- **Shell**: pipes, redirects, `&&` / `||`, variables, globs and the everyday commands; no `sed`, `awk`, `find` or loops yet
- **Node.js runtime**: CommonJS, ES modules, polyfills of the built-in modules
- **npm**: `npm install`, `npm run`, `npx` and `npm create` against the public registry
- **Networking**: preview URLs for in-container servers through a service worker, or a real `http.Server` on Node
- **Terminal**: xterm.js adapter
- **Persistence**: save and restore the filesystem with IndexedDB or OPFS
- **Server-resident mode**: run the kernel on Node and drive it from a browser tab ([`NODE.md`](packages/webcontainer/NODE.md), [example](examples/server-resident-container/))
- **Small**: the WASM kernel is about 200 KB gzipped

## Compatibility

| Area | Status |
| ---- | ------ |
| Public API (`boot`, `mount`, `fs`, `spawn`, `export`, `on`, `teardown`) | ✓ |
| Vite and Next.js (pages, app router, API routes, HMR) | ✓ |
| SvelteKit, Astro, Remix, Qwik | ✓ dev, HMR, build and serve |
| Nuxt | ◐ dev, HMR, build and serve |
| Vite 8 (rolldown) | ◐ dev, HMR, build and serve |
| npm packages through `require()` | ~ 97.9% of the packages that load in Node also load here (2,000-package sample) |
| Isolation | ✓ sandboxed by default |
| `worker_threads` | ◐ real threads for `eval` workers and wasm pool workers (napi-rs, emnapi); other file workers are cooperative |
| Native `.node` modules | ✗ not loaded; napi-rs wasm32-wasi fallbacks are |
| Binary snapshots | ✓ the `@webcontainer/snapshot` format, in and out |
| `auth.*` | ~ a no-op stub |

✓ in the default test suite · ◐ opt-in browser tests · ~ partial · ✗ not working

"Loads" means `require()` returned without throwing, not that the package runs correctly. Per-framework and per-API detail: [`docs/CAPABILITY-MATRIX.md`](docs/CAPABILITY-MATRIX.md).

## Quick Start

```bash
npm install @dyspel/webcontainer
```

The same code runs in a browser page and in Node.js 20.16 or later (save it as `index.mjs` and run `node index.mjs`):

```js
import { WebContainer } from '@dyspel/webcontainer';

// One container per page.
const container = await WebContainer.boot();

// Put files in its filesystem.
await container.mount({
  'index.js': { file: { contents: 'console.log("Hello from WebContainer!")' } },
});

// Run them with Node.js inside the container.
const proc = await container.spawn('node', ['index.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
console.log('exit code', await proc.exit);
```

To try it without writing code, `npx webcontainer` opens a shell inside a container, and `npx webcontainer examples` lists eight runnable examples (files, `npm install`, shell, stdin, file watching, a server, export) that ship in the package's [`examples/`](packages/webcontainer/examples/) folder. The same examples are in the [package README](packages/webcontainer/README.md#examples); the release checks run each of them against the packed package.

## Requirements

Your page must be served with cross-origin isolation headers:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

## Demos

```bash
./start.sh --build      # build the package, then serve the bash demo on http://localhost:5210
```

- **`demo/bash/`**: a standalone shell with `node`, `npm`, `git` and 20+ builtins.
- **`demo/reference/`**: about 25 single-page demos (framework boots, Vite templates, kernel features), on port 5199:

```bash
cd demo/reference && npm install && npm start
```

### Host integration hooks

Extensions beyond the `@webcontainer/api` surface, for hosts that run tools or agents inside the container:

| Hook | What it does |
|---|---|
| `git` | isomorphic-git behind `container.spawn('git', [...])` |
| `container.setShellExecutor(fn)` | Hands commands the built-in shell does not implement to a host callback |
| `createFetchIpcBridge(container, { allowedHosts })` | Lets guest code make HTTP requests through the host, for allow-listed hosts |
| `node:sqlite` | `DatabaseSync` over sql.js: in-memory databases only, and `sql.js` must be installed in the guest |

## Testing

The test suite is in `packages/webcontainer/tests` (see [Building from Source](#building-from-source)). The bash demo also ships two suites that run inside the container:

```bash
# In the bash demo (http://localhost:5210):
node test-tools.mjs       # 24 tool tests
node test-agentic.js      # 35 workflow tests: files, shell, git, multi-file projects
```

## Examples

| Example | Description |
|---------|-------------|
| [`terminal`](examples/terminal/) | An interactive shell in xterm.js |
| [`basic-playground`](examples/basic-playground/) | Editor + terminal + iframe preview |
| [`full-ide`](examples/full-ide/) | File tree, tabbed editor, multiple terminals |
| [`server-resident-container`](examples/server-resident-container/) | The kernel on Node, driven from a thin browser tab over WebSocket |

The first three install the package from npm and run with `npm install && npm run dev` in their directory. The fourth has its own [README](examples/server-resident-container/README.md).

**terminal**: `jsh` in xterm.js, running shell commands, `node` and `npm` inside the container.

![terminal: a shell in the browser running commands in the container](examples/terminal/screenshot.png)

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

### Stress tests

`scripts/stress/run.sh` tests the packed package as a consumer installs it,
under load and for a long time. Each run writes a JSON result to
`$WC_STRESS_DIR` (default `/tmp/wc-stress`).

```bash
scripts/stress/run.sh pack                         # build and pack this checkout first

# Browser (needs Playwright): boot, install a Vite or Next.js app, run its dev server in a
# preview, then request bursts and an edit loop that checks every edit arrives by hot update.
scripts/stress/run.sh browser vite 60 47196        # framework, minutes, host page port
SNAP=1 scripts/stress/run.sh browser next 15 47197 # also snapshot and restore during the run

# Node
scripts/stress/run.sh node tools 20000             # mixed tool calls, checked against a model of the files
scripts/stress/run.sh node mcp 5000                # webcontainer-mcp over stdio, with cancellations
scripts/stress/run.sh node many 10 4               # 10 containers side by side, 4 cycles
scripts/stress/run.sh node heap exec 500           # heap kept per operation after GC
```

## Known Limitations

| Area | Status |
|------|--------|
| `net` to external hosts | Needs a TCP-over-WebSocket relay that you host (`WC_TLS_RELAY_URL`). Loopback works without one. |
| `tls.connect` | Works through the same relay. Plain HTTPS through `fetch()` needs none. |
| `http2` | `createServer` and `connect` throw. |
| `dns` | `lookup` resolves loopback names only; `resolve*` fail with `ENOTIMPL`. |
| `dgram` (UDP) | A stub: calls succeed and the data is dropped. |
| `cluster` | Not available. Use `worker_threads`. |
| `crypto` keys and signatures | RSA with PKCS#1 v1.5 only, and not constant-time. Use `crypto.webcrypto.subtle` for anything else. |
| `worker_threads` | Real threads for `eval` workers on cross-origin-isolated pages; file workers are cooperative. |
| `child_process.fork()` | Cooperative by default; real threads with `WC_REAL_FORK=1`. |
| `child_process.execSync` | Shell builtins and utilities, and npm's read-only queries (`npm config get`, `npm -v`, `npm root`, `npm prefix`); throws for `node`, other `npm` commands and `npx`. Use `spawn`. |
| `fs` metadata | No permissions, ownership, timestamps or hard links: `chmod` and `chown` only check the path, `utimes` does nothing, `link` copies. |
| Browser globals in the guest | `window` and a stub `document` exist. `typeof window` answers as Node does in modules loaded the Node way. |
| `AsyncLocalStorage` | The store survives `await`, timers, `process.nextTick`, `queueMicrotask`, stream events and `MessagePort` messages in code loaded from files, including code a direct `eval` runs from a string literal (webpack's dev bundles). Other code compiled at run time (`new Function`, `eval` of a computed string) and modules loaded before the first instance existed lose it after an `await`. |
| `node` command-line options | `-e`, `-p` and a script path work. `-r`, `--import`, `--loader`, `--env-file`, `--conditions`, `--watch` and `--test` are refused. |
| `os.cpus()` | Reports one CPU. |
| Built-in module surface | 85.7% of Node 24's 1,204 built-in members exist. The rest are absent, not stubbed. |

The reason behind each, and the workarounds: [`docs/CAPABILITY-MATRIX.md`](docs/CAPABILITY-MATRIX.md#9-nodejs-api-limits-in-detail).

## Supported Commands

| Command | Description |
|---------|-------------|
| `node` | Run a file or inline code (`-e`, `-p`) |
| `npm` | `install`, `ci`, `run`, `start`, `test`, `uninstall`, `update`, `list` and more |
| `npx` | Run package binaries |
| `pnpm`, `yarn` | Accepted and routed to the npm engine |
| `jsh`, `sh` | Interactive shell |
| `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `head`, `tail`, `grep` | File and text utilities |
| `echo`, `pwd`, `which`, `env`, `export`, `cd` | Shell builtins |
| `git` | Version control, through isomorphic-git |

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
