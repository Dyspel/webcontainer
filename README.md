# @aspect/webcontainer

Open-source WebContainer runtime engine — run Node.js natively in the browser.

A drop-in replacement for [`@webcontainer/api`](https://webcontainers.io/) built with a Rust/WASM kernel. Provides a virtual filesystem, process management, shell, npm support, and Node.js compatibility — all running entirely in the browser with no backend server.

## Features

- **Virtual Filesystem** — Inode-based VFS with full POSIX-like operations, symlinks, file watching
- **Process Management** — Spawn processes, pipes, signals, environment variables
- **Shell** — Bash-like shell with pipes, redirects, `&&`/`||`, variable expansion, globs
- **Node.js Runtime** — CommonJS `require()`, ES modules, built-in module polyfills (`fs`, `path`, `http`, `os`, `util`, etc.)
- **npm Support** — `npm install`, `npm run`, `npx` with registry fetching and dependency resolution
- **Networking** — Service Worker HTTP intercept for in-container dev servers
- **Terminal Integration** — xterm.js adapter with ANSI passthrough and resize propagation
- **Persistence** — Save/restore VFS state via IndexedDB or OPFS
- **Small footprint** — WASM kernel ~370KB gzipped

## Quick Start

```bash
npm install @aspect/webcontainer
```

```ts
import { WebContainer } from '@aspect/webcontainer';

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
│  │       @aspect/webcontainer  (TypeScript API)       │  │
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
import { attachTerminal } from '@aspect/webcontainer';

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
+ import { WebContainer } from '@aspect/webcontainer';
```

The API is compatible. See [docs/MIGRATION.md](docs/MIGRATION.md) for details.

## Project Structure

```
├── crates/
│   ├── kernel/        # WASM entry point, wasm_bindgen exports
│   ├── vfs/           # Inode-based virtual filesystem
│   ├── process/       # Process table, spawn, signals, pipes
│   ├── shell/         # Lexer → Parser → AST → Executor
│   ├── network/       # Virtual TCP, port registry, HTTP routing
│   ├── package/       # npm resolver, CDN fetcher, installer
│   └── node-compat/   # Node.js built-in module polyfills
├── packages/
│   └── webcontainer/  # npm package (@aspect/webcontainer)
├── examples/          # Example applications
├── docs/              # API docs and migration guide
└── scripts/           # Build and test scripts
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

## Supported Commands

| Command | Description |
|---------|-------------|
| `node` | Execute JS files or inline code (`-e`, `-p`) |
| `npm` | Package manager (`install`, `run`, `start`) |
| `npx` | Execute npm package binaries |
| `jsh` / `sh` | Interactive shell |
| `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch` | File utilities |
| `echo`, `pwd`, `which`, `env`, `export`, `cd` | Shell builtins |
| `head`, `tail`, `grep` | Text utilities |

## License

MIT
