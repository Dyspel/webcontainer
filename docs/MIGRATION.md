# Migration Guide: @webcontainer/api → @dyspel/webcontainer

`@dyspel/webcontainer` is a drop-in replacement for `@webcontainer/api`. Most code works without changes.

## Step 1: Change the import

```diff
- import { WebContainer } from '@webcontainer/api';
+ import { WebContainer } from '@dyspel/webcontainer';
```

That's it for most applications. The API surface is compatible. One default
differs and is worth reading before you ship: [the sandbox](#the-sandbox-is-on-by-default).

## Step 2: Update package.json

```diff
  "dependencies": {
-   "@webcontainer/api": "^1.x.x"
+   "@dyspel/webcontainer": "^0.1.0"
  }
```

## API Compatibility

### Fully compatible

These work identically:

| API | Status |
|-----|--------|
| `WebContainer.boot()` | Compatible |
| `container.fs.readFile()` | Compatible |
| `container.fs.writeFile()` | Compatible |
| `container.fs.readdir()` | Compatible |
| `container.fs.mkdir()` | Compatible |
| `container.fs.rm()` | Compatible |
| `container.fs.rename()` | Compatible |
| `container.fs.watch()` | Compatible |
| `container.mount(tree)` | Compatible |
| `container.spawn(cmd, args)` | Compatible |
| `container.on('server-ready')` | Compatible |
| `container.on('port')` | Compatible |
| `container.on('error')` | Compatible |
| `container.teardown()` | Compatible |
| `container.workdir` | Compatible |
| `container.export()` | Compatible |
| `process.exit` | Compatible |
| `process.input` | Compatible |
| `process.output` | Compatible |
| `process.kill()` | Compatible |
| `process.resize()` | Compatible |
| `FileSystemTree` types | Compatible |
| `BootOptions` | Compatible |
| `SpawnOptions` | Compatible |

### New features (not in @webcontainer/api)

| API | Description |
|-----|-------------|
| `precompileKernel()` | Pre-compile WASM for faster boot |
| `BootOptions.isolation`, `WebContainer.bootIsolated()` | Choose or configure the sandbox; see below |
| `container.setOutboundHandler()` | Route the guest's external requests through the host |
| `container.previewUrl(port)` | The URL the Service Worker routes to a container port |
| `spawn` options `timeout`, `signal` | Kill a process after a delay or on abort |
| `attachTerminal(term, proc)` | xterm.js adapter with auto-cleanup |
| `ANSI` escape helpers | Cursor, color, erase utilities |
| `container.getPersistence()` | IndexedDB/OPFS state persistence |
| `PersistenceManager` | Snapshot/restore VFS state |
| `createPersistenceBackend()` | Direct backend access |

### The sandbox is on by default

In a browser, `WebContainer.boot()` runs the container inside a sandboxed
opaque-origin iframe. Guest code cannot read the host page's cookies, storage
or DOM. `boot()` resolves to a proxy with the same methods, so calling code
does not change, with these exceptions:

- `teardown()` returns a promise on the proxy.
- WebSocket upgrades on preview URLs are not forwarded into the sandbox.
- The guest can only reach your origin and the npm registry unless you widen
  the policy with `bootIsolated({ connectSrc })` or install
  `setOutboundHandler()`.

To run in the page's own realm instead, with no security boundary:

```ts
const container = await WebContainer.boot({ isolation: 'same-realm' });
```

Details: [isolation.md](isolation.md).

### Behavioral differences

1. **Runtime engine**: Uses a Rust/WASM kernel instead of a proprietary binary. WASM binary is ~175KB gzipped (457KB raw).

2. **Node.js compatibility**: Most Node.js built-in modules are polyfilled. Native C++ addons are not supported (same as @webcontainer/api).

3. **Shell**: Uses `jsh` (JavaScript Shell) with bash-like syntax. Supports pipes, redirects, `&&`/`||`, variable expansion, and globs.

4. **npm packages**: Fetched from registry.npmjs.org with CDN fallbacks. Packages with native addons won't work.

5. **Single instance**: Like @webcontainer/api, only one instance per page. Call `teardown()` before booting a new one.

The full reference is [API.md](API.md); what is and is not supported, with the
test behind each claim, is in [CAPABILITY-MATRIX.md](CAPABILITY-MATRIX.md).

## TypeScript

All types are exported and compatible:

```ts
import type {
  BootOptions,
  FileSystemTree,
  FileNode,
  DirectoryNode,
  SymlinkNode,
  SpawnOptions,
  WebContainerProcess,
  FileSystemAPI,
  DirEnt,
  BufferEncoding,
} from '@dyspel/webcontainer';
```

## Cross-Origin Headers

Same requirements as @webcontainer/api:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

For Vite:

```ts
// vite.config.ts
export default {
  server: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
};
```

## Troubleshooting

### "Only one WebContainer instance can be booted per page"

Call `teardown()` on the existing instance before booting a new one.

### WASM fails to load

Ensure your server serves `.wasm` files with `Content-Type: application/wasm`. The WASM binary must be accessible at the expected path relative to your application.

### Service Worker registration fails

Not fatal — the container works without it, but in-container HTTP servers won't be accessible via iframe preview. Ensure your page is served over HTTPS (or localhost).

### SharedArrayBuffer not available

The runtime works without `SharedArrayBuffer` using `postMessage`-based communication. For better performance, serve with cross-origin isolation headers.
