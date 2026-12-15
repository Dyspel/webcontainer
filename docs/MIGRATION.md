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

### Compatible

These behave the same under the default sandboxed boot and under
`isolation: 'same-realm'`. `tests/api-parity-browser.test.ts` runs the same
calls in both modes in Chromium and checks that the results are equal and
are the documented ones. The exceptions are in the next table.

| API | Status |
|-----|--------|
| `WebContainer.boot()` | Compatible |
| `container.fs.readFile()` | Compatible, with relative paths (see below) |
| `container.fs.writeFile()` | Compatible, including string encodings |
| `container.fs.readdir()` | Compatible, including `withFileTypes` and `'buffer'` |
| `container.fs.mkdir()` | Compatible; `recursive: true` resolves with the path |
| `container.fs.rm()` | Compatible; `force: true` ignores a missing path |
| `container.fs.rename()` | Compatible |
| `container.fs.watch()` | Compatible |
| `container.mount(tree)` | Compatible |
| `container.spawn(cmd, args, options)` | Compatible: `cwd` (relative to the workdir), `env`, `output` |
| `container.on('server-ready')` | Compatible |
| `container.on('port')` | Compatible; `'close'` after `server.close()` or a kill |
| `container.on('error')` | Compatible; fired when the Service Worker fails to register |
| `container.on('preview-message')` | Compatible, with `forwardPreviewErrors` |
| `container.on('xdg-open')`, `container.on('code')` | Compatible |
| `container.teardown()` | Compatible; later calls reject |
| `container.workdir` | Compatible, including `workdirName` |
| `container.export()` | Compatible |
| `process.exit` | Compatible |
| `process.input` | Compatible |
| `process.output` | Compatible |
| `process.kill()` | Compatible; also closes the process's servers |
| `FileSystemTree` types | Compatible |

### Differences

| Area | Behaviour here |
|------|----------------|
| Absolute `fs` paths | An absolute path starts at the container's real root, so `fs.readFile('/package.json')` does not find the workdir's `package.json`. Use `'package.json'` or `` `${container.workdir}/package.json` ``. |
| `mount(tree, { mountPoint })` | A relative `mountPoint` is taken from the root: `'mnt'` mounts at `/mnt`, not under the workdir. Pass an absolute path. |
| Terminal size | `spawn(…, { terminal })` and `process.resize()` are accepted, but a `node` process does not see them: `process.stdout.columns` and `rows` report 120 × 40. |
| A second `boot()` without `teardown()` | The default sandboxed boot starts a second, independent container in its own iframe. Same-realm throws. |
| `BootOptions.coep` | Accepted and ignored. Send the headers from your server (below). |
| `fs` errors | A rejection is an `Error` under the sandbox and a plain string under same-realm. Neither carries a Node-style `code`. |
| `teardown()` | Returns a promise under the sandbox and `void` under same-realm. |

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
- A second `boot()` without `teardown()` starts a second container instead
  of throwing.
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

1. **Runtime engine**: Uses a Rust/WASM kernel instead of a proprietary binary. The WASM binary is about 200 KB gzipped (540 KB raw).

2. **Node.js compatibility**: Most Node.js built-in modules are polyfilled. Native C++ addons are not supported (same as @webcontainer/api).

3. **Shell**: Uses `jsh` (JavaScript Shell) with bash-like syntax: pipes, redirects, `&&`/`||`, `$VAR`/`${VAR}`/`$?`, `~`, globs and `export`/`unset`. Its commands are `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `head`, `tail`, `grep`, `wc`, `sort`, `uniq`, `cut`, `tr`, `basename`, `dirname`, `seq`, `echo`, `env`, `which`, `test` and `cd`, plus `node`, `npm`, `npx` and `git`. There is no `sed`, `awk`, `find`, `xargs`, `date`, and no `for`/`while` loops.

4. **npm packages**: Fetched from registry.npmjs.org with CDN fallbacks. Packages with native addons won't work.

5. **Single instance**: under `isolation: 'same-realm'`, only one instance per page, as in @webcontainer/api; call `teardown()` before booting a new one. The default sandboxed boot does not enforce this.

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

Not fatal — the container works without it, but in-container HTTP servers won't be accessible via iframe preview. The container emits an `error` event with the reason. Ensure your page is served over HTTPS (or localhost) and the worker script is served from your site root.

### SharedArrayBuffer not available

The runtime works without `SharedArrayBuffer` using `postMessage`-based communication. For better performance, serve with cross-origin isolation headers.
