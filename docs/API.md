# @dyspel/webcontainer API Reference

Drop-in replacement for `@webcontainer/api`: a Rust/WASM kernel that runs
Node.js projects in the browser. Everything marked **extension** is not part of
the upstream API.

## Installation

```bash
npm install @dyspel/webcontainer
```

## Quick Start

```ts
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();

await container.mount({
  'index.js': {
    file: { contents: 'console.log("Hello from WebContainer!")' },
  },
});

const proc = await container.spawn('node', ['index.js']);

const reader = proc.output.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  console.log(value);
}
```

## Requirements

The page must be served with cross-origin isolation headers:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

These enable `SharedArrayBuffer`. They are unrelated to the guest sandbox
described in [isolation.md](isolation.md).

## Entry points

| Import | Contents |
|--------|----------|
| `@dyspel/webcontainer` | `WebContainer`, `auth`, `configureAPIKey`, the preview utilities, all types, and the extensions on this page |
| `@dyspel/webcontainer/utils` | `reloadPreview`, `isPreviewMessage`, `PreviewMessageType` |
| `@dyspel/webcontainer/connect` | `setupConnect` |
| `@dyspel/webcontainer/node` | **extension** — `bootNode`, `precompileNodeKernel`. See `packages/webcontainer/NODE.md` |
| `@dyspel/webcontainer/persistence` | **extension** — `PersistenceManager`, `createPersistenceBackend` |
| `@dyspel/webcontainer/shared-worker-entry` | **extension** — one kernel shared across tabs through a `SharedWorker` |
| `@dyspel/webcontainer/remote-client` | **extension** — `connectRemoteContainer`, a client for a container running on a server |
| `@dyspel/webcontainer/wasm/*` | The kernel binary and its glue |

---

## WebContainer

### `WebContainer.boot(options?)`

Boot a container.

```ts
const container = await WebContainer.boot({
  workdirName: 'project',
  forwardPreviewErrors: true,
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `coep` | `'require-corp' \| 'credentialless' \| 'none'` | — | Accepted for compatibility and ignored; send the headers from your server |
| `workdirName` | `string` | `'project'` | Working directory name; the workdir is `/home/<workdirName>` |
| `forwardPreviewErrors` | `boolean \| 'exceptions-only'` | `false` | Forward errors from preview iframes as `preview-message` events |
| `previewUrlFormat` | `'path' \| 'subdomain' \| 'localhost'` | `'path'` | **extension** — see [`previewUrl`](#containerpreviewurlport-format--extension) |
| `isolation` | `'iframe' \| 'same-realm' \| 'none'` | isolated in a browser | **extension** — see below |

**Isolation.** In a browser, `boot()` runs the container in a sandboxed
opaque-origin iframe and resolves to an `IsolatedWebContainer`, a proxy with
the same methods. `isolation: 'same-realm'` (alias `'none'`) runs it in the
caller's realm with no security boundary and resolves to a `WebContainer`.
`isolation: 'iframe'` requires the sandbox and throws where an iframe cannot
exist. On Node there is no DOM, so `boot()` always runs same-realm.

**Returns:** `Promise<WebContainer | IsolatedWebContainer>`; narrowed to
`Promise<WebContainer>` when `isolation` is `'same-realm'` or `'none'`.

**Throws:** in a browser, if a container is already booted on the page (or a
boot is still in progress), in either mode. Call `teardown()` first. On Node,
several containers per process are supported.

`workdirName`, `previewUrlFormat` and `forwardPreviewErrors` behave the same
in both modes; `tests/api-parity-browser.test.ts` checks each under both in
Chromium.

The differences between the two classes are listed in
[isolation.md](isolation.md#what-differs-from-same-realm). On this page,
"same-realm only" marks a method the isolated proxy does not have.

### `WebContainer.bootIsolated(options?)` — extension

What `boot()` calls when it isolates. Takes `BootOptions` plus:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `connectSrc` | `string \| string[]` | host origin + `https://registry.npmjs.org` | CSP `connect-src` for the guest. `"'none'"` blocks all outbound requests; `'*'` removes the restriction |
| `wasmBytes` | `ArrayBuffer \| Uint8Array` | fetched from the package's `wasm/` asset | Kernel binary, for bundlers that relocate the asset |
| `runtimeSource` | `string` | the bundle shipped in the package | Custom guest runtime |

**Returns:** `Promise<IsolatedWebContainer>`

---

### `container.fs`

The filesystem API. See [FileSystemAPI](#filesystemapi).

### `container.workdir`

The absolute path of the working directory.

```ts
console.log(container.workdir); // '/home/project'
```

### `container.path`

The default `PATH` for spawned processes: the project's
`node_modules/.bin` followed by the usual system directories.

---

### `container.mount(tree, options?)`

Mount files into the container.

```ts
await container.mount({
  src: {
    directory: {
      'index.js': { file: { contents: 'console.log("hi")' } },
    },
  },
  'package.json': {
    file: { contents: '{ "name": "my-app" }' },
  },
});
```

| Name | Type | Description |
|------|------|-------------|
| `tree` | `FileSystemTree \| Uint8Array \| ArrayBuffer` | A tree, or a binary snapshot in the `@webcontainer/snapshot` format. An invalid snapshot rejects |
| `options.mountPoint` | `string` | Mount at this path instead of the workdir. Rooted at the workdir like the `fs` API: `'mnt'` and `'/mnt'` are both `<workdir>/mnt` |

---

### `container.spawn(command, args?, options?)`

Start a process.

```ts
const install = await container.spawn('npm', ['install']);
const exitCode = await install.exit;

const proc = await container.spawn('node', ['app.js'], {
  cwd: 'src',
  env: { NODE_ENV: 'production', PORT: 3000 },
  terminal: { cols: 80, rows: 24 },
  timeout: 30_000,
});
```

| Name | Type | Description |
|------|------|-------------|
| `command` | `string` | See [Supported commands](#supported-commands) |
| `args` | `string[]` | Arguments |
| `options.cwd` | `string` | Working directory: absolute, or relative to the workdir. Defaults to the workdir |
| `options.env` | `Record<string, string \| number \| boolean>` | Environment variables |
| `options.output` | `boolean` | When `false`, no output is sent back |
| `options.terminal` | `{ cols, rows }` | Size of the attached terminal: a `node` process reports it as `process.stdout.columns` and `rows`. Without it, `node` reports 120 × 40 |
| `options.timeout` | `number` | **extension** — kill the process after this many milliseconds |
| `options.signal` | `AbortSignal` | **extension** — kill the process when the signal aborts |

**Returns:** `Promise<WebContainerProcess>`

`npm install` installs the versions `package-lock.json` records (lockfile v1, v2 or v3) while the lock still satisfies `package.json`, as npm does. A stale lock is ignored and the install resolves from `package.json`. It then writes `package-lock.json` (v3) and, when packages were named, `package.json`. The save options `-D`, `-O`, `-P`, `-E`, `--save-peer`, `--no-save` and `--no-package-lock` work as in npm. `npm ci` fails without a lockfile; with a stale one it resolves from `package.json` instead of failing, which npm does not.

---

### `container.export(path?, options?)`

Export the filesystem.

```ts
const tree = await container.export();                       // FileSystemTree
const dist = await container.export('dist', { format: 'zip' }); // Uint8Array
```

| Name | Type | Description |
|------|------|-------------|
| `path` | `string` | Directory to export. A relative path resolves against the workdir |
| `options.format` | `'json' \| 'binary' \| 'zip'` | `'json'` (default) returns a `FileSystemTree`; `'binary'` returns a `@webcontainer/snapshot` that `mount()` accepts; `'zip'` returns a zip archive |
| `options.includes` | `string[]` | Glob patterns to include from within excluded folders |
| `options.excludes` | `string[]` | Glob patterns to leave out |

**Returns:** `Promise<FileSystemTree | Uint8Array>`

---

### `container.on(event, listener)`

Register a listener. Returns an unsubscribe function.

```ts
const off = container.on('server-ready', (port, url) => {
  iframe.src = url;
});
off();
```

| Event | Listener | Fired when |
|-------|----------|------------|
| `'server-ready'` | `(port: number, url: string) => void` | A server starts listening |
| `'port'` | `(port: number, type: 'open' \| 'close', url: string) => void` | A port opens, or closes (the server closes or its process is killed) |
| `'error'` | `(error: { message: string }) => void` | An internal error occurs. In a browser: the Service Worker failed to register, so preview URLs will not load |
| `'preview-message'` | `(message: PreviewMessage) => void` | A preview iframe reports an error (needs `forwardPreviewErrors`) |
| `'xdg-open'` | `(text: string) => void` | Guest code asks to open a URL |
| `'code'` | `(type: 'open' \| 'diff', event: { files }) => void` | Guest code asks the editor to open or diff files |

---

### `container.previewUrl(port, format?)` — extension

Build the URL that the Service Worker routes to a port inside the container.

| Format | URL | Needs |
|--------|-----|-------|
| `'path'` (default) | `{origin}/_container/{port}/` | nothing |
| `'subdomain'` | `{protocol}//{port}.{hostname}` | wildcard DNS for `*.{hostname}` |
| `'localhost'` | `http://localhost:{port}` | the host machine only |

The default comes from `BootOptions.previewUrlFormat`.

### `container.setPreviewScript(src, options?)`

Inject a script into every preview HTML response, just before `</body>`.
`options` sets the tag's `type` (`'module' | 'importmap'`), `defer` and
`async`.

---

### `container.setOutboundHandler(handler)` — extension

Route the guest's requests to external origins through the host.

```ts
container.setOutboundHandler(async ({ url, method, headers, body }) => {
  const res = await fetch('/proxy?url=' + encodeURIComponent(url), { method, headers, body });
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: new Uint8Array(await res.arrayBuffer()),
  };
});
```

The handler receives `{ url, method, headers, body? }` and returns
`{ status, statusText?, headers?, body? }`; bodies are `Uint8Array`. Pass
`null` to go back to direct requests. Loopback traffic to a port bound inside
the container never reaches it.

A request the guest makes directly is a cross-origin browser request and fails
unless the target sends CORS headers. This is the seam for a same-origin proxy
or a server-side fetch.

### `container.setShellExecutor(executor)` — extension, same-realm only

Handle shell commands the built-in dispatcher does not implement.

```ts
container.setShellExecutor(async ({ command, args, cwd, env }) => {
  return { stdout: '', stderr: `${command}: not available\n`, exitCode: 127 };
});
```

The executor returns `{ stdout?, stderr?, exitCode }`. One executor at a time;
pass `null` to clear it.

### `container.connectEthereumProvider(options)` — extension, same-realm only

Connect a host EIP-1193 provider (typically `window.ethereum`) to the
`window.ethereum` shim that previews see.

| Option | Description |
|--------|-------------|
| `provider` | The host provider, with a `request({ method, params })` method |
| `approve` | Called for signing methods; they are rejected unless it resolves `true` |
| `exposeRealAccount`, `previewAccount` | Control which account previews see |

Read-only methods are relayed, signing methods need `approve`, and unknown
methods are denied. Returns `false` when no Service Worker bridge is active.

---

### `container.teardown()`

Kill all processes and release the container. Running processes exit with
`-1`, and every later call, `fs` included, rejects. Returns `void` in
same-realm mode and a `Promise<void>` on the isolated proxy; the promise
resolves within five seconds even if the sandbox does not answer, and the
iframe is removed.

### `container.getPersistence(options?)` — extension

The [PersistenceManager](#persistencemanager--extension) for this container, created on
first use.

---

## FileSystemAPI

Available on `container.fs`. Paths are rooted at the workdir, as in
`@webcontainer/api`: `'/package.json'` and `'package.json'` are both the
workdir's `package.json`, and `..` cannot climb above the workdir. An absolute
path that already names a location inside the workdir
(`'/home/project/src/a.js'`) is kept as it is.

### `fs.readFile(path, encoding?)`

```ts
const bytes = await container.fs.readFile('/home/project/image.png');        // Uint8Array
const text  = await container.fs.readFile('/home/project/index.js', 'utf8'); // string
```

### `fs.writeFile(path, data, options?)`

```ts
await container.fs.writeFile('/home/project/hello.txt', 'Hello!');
await container.fs.writeFile('/home/project/data.bin', new Uint8Array([1, 2, 3]));
await container.fs.writeFile('/home/project/b64.txt', 'SGk=', { encoding: 'base64' });
```

### `fs.readdir(path, options?)`

```ts
const names = await container.fs.readdir('/home/project');

const entries = await container.fs.readdir('/home/project', { withFileTypes: true });
for (const entry of entries) {
  console.log(entry.name, entry.isDirectory() ? 'dir' : 'file');
}
```

`encoding: 'buffer'` returns names as `Uint8Array`.

### `fs.mkdir(path, options?)`

```ts
await container.fs.mkdir('/home/project/src/components', { recursive: true });
```

With `recursive: true` it resolves with the path.

### `fs.rm(path, options?)`

```ts
await container.fs.rm('/home/project/dist', { recursive: true, force: true });
```

`force: true` resolves when the path does not exist.

### `fs.rename(oldPath, newPath)`

```ts
await container.fs.rename('/home/project/old.js', '/home/project/new.js');
```

### `fs.watch(path, options?, listener?)`

```ts
const watcher = container.fs.watch('/home/project/src', (event, filename) => {
  console.log(`${event}: ${filename}`); // event is 'rename' or 'change'
});
watcher.close();
```

---

## WebContainerProcess

Returned by `container.spawn()`.

| Member | Type | Description |
|--------|------|-------------|
| `exit` | `Promise<number>` | Resolves with the exit code |
| `input` | `WritableStream<string>` | stdin |
| `output` | `ReadableStream<string>` | stdout and stderr, combined |
| `kill()` | | Terminate the process; its exit code is `-1`, and any server it was listening with closes |
| `resize({ cols, rows })` | | Resize the attached terminal. A `node` process sees the new size, a `'resize'` event on `process.stdout` and `process.stderr`, and `SIGWINCH`; under the interactive shell the command in the foreground gets it |

```ts
const proc = await container.spawn('node', ['-i']);
const writer = proc.input.getWriter();
await writer.write('1 + 1\n');
await writer.write('.exit\n');
await writer.close();
```

---

## Terminal integration — extension

### `attachTerminal(terminal, process, options?)`

Connect an xterm.js terminal, or anything with the same shape, to a process.

```ts
import { attachTerminal } from '@dyspel/webcontainer';
import { Terminal } from 'xterm';

const terminal = new Terminal();
terminal.open(document.getElementById('terminal'));

const proc = await container.spawn('jsh');
const attachment = attachTerminal(terminal, proc, { clear: true });

attachment.dispose();                  // detach
const exitCode = await attachment.exit; // or wait for exit
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `clear` | `boolean` | `false` | Clear the terminal before attaching |
| `autoDispose` | `boolean` | `true` | Detach when the process exits |

```ts
interface ITerminal {
  onData(callback: (data: string) => void): { dispose(): void };
  onResize?(callback: (size: { cols: number; rows: number }) => void): { dispose(): void };
  write(data: string): void;
  readonly cols: number;
  readonly rows: number;
}
```

### `ANSI`

Escape-sequence helpers: cursor movement (`cursorTo(col)`,
`cursorPosition(row, col)`, …), erasing (`eraseScreen`, `eraseLine`, …),
styles (`bold`, `dim`, `reset`, …) and colours.

```ts
import { ANSI } from '@dyspel/webcontainer';

terminal.write(ANSI.eraseScreen);
terminal.write(ANSI.green + 'OK' + ANSI.reset);
```

---

## PersistenceManager — extension

Save and restore the filesystem across sessions in IndexedDB or OPFS.

```ts
const persistence = container.getPersistence({
  backend: 'indexeddb',          // or 'opfs'; default 'indexeddb'
  name: 'my-project',            // default 'webcontainer'
  maxStorage: 50 * 1024 * 1024,  // default 100 MB
});
```

| Method | Description |
|--------|-------------|
| `saveSnapshot()` | Save the whole filesystem |
| `restoreSnapshot()` | Restore the latest snapshot. Resolves `false` when there is none |
| `persistFile(path)` | Save one file |
| `restoreFile(path)` | Restore one file. Resolves `false` when it was never saved |
| `listPersistedFiles()` | Paths saved with `persistFile` |
| `clear()` | Delete everything persisted |
| `getUsage()` | `{ bytes, formatted }` |

```ts
if (!(await persistence.restoreSnapshot())) {
  await container.mount(defaultFiles);
}
```

Under the default isolated boot the data is stored in the host page's origin;
the sandbox has no storage of its own.

---

## Host bridges — extension

### `createFetchIpcBridge(container, options)`

Host side of a file-based fetch channel. The guest writes a request to
`<ipcDir>/req-<id>.json`, the host performs it and writes
`<ipcDir>/res-<id>.json`. Returns a function that stops the bridge.

```ts
import { createFetchIpcBridge } from '@dyspel/webcontainer';

const stop = createFetchIpcBridge(container, {
  allowedHosts: ['api.example.com'],
});
```

| Option | Default | Description |
|--------|---------|-------------|
| `allowedHosts` | required | Hostnames the bridge will forward to. `'*'` allows any |
| `ipcDir` | `/home/project/.fetch-ipc` | Directory the frames are exchanged in |
| `pollIntervalMs` | `50` | How often the directory is polled |
| `fetchImpl` | `globalThis.fetch` | The fetch used on the host |
| `log` | no-op | Diagnostics sink |

For new code prefer [`setOutboundHandler`](#containersetoutboundhandlerhandler--extension),
which needs no cooperation from the guest.

---

## Performance — extension

### `precompileKernel()`

Compile the kernel ahead of `boot()`. Takes no arguments; the binary is
resolved from the package.

```ts
import { precompileKernel } from '@dyspel/webcontainer';

precompileKernel();                          // early, before user interaction
const container = await WebContainer.boot(); // reuses the compiled module
```

---

## Preview utilities

From `@dyspel/webcontainer` or `@dyspel/webcontainer/utils`.

| Export | Description |
|--------|-------------|
| `reloadPreview(iframe, hardRefreshTimeout = 200)` | Ask a preview iframe to reload; falls back to resetting `iframe.src` after the timeout |
| `isPreviewMessage(data)` | Type guard for messages forwarded from previews |
| `PreviewMessageType` | Enum of preview message kinds |

## Auth

`auth` and `configureAPIKey` exist so code written for `@webcontainer/api`
compiles and runs. This package is self-hosted: `configureAPIKey` does nothing
and `auth.init()` reports `need-auth`.

---

## FileSystemTree types

```ts
const file: FileNode = {
  file: { contents: 'console.log("hi")' },
};

const binary: FileNode = {
  file: { contents: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
};

const dir: DirectoryNode = {
  directory: {
    'index.js': { file: { contents: '...' } },
    lib: {
      directory: {
        'utils.js': { file: { contents: '...' } },
      },
    },
  },
};

const link: SymlinkNode = {
  file: { symlink: '../shared/config.js' },
};
```

---

## Supported commands

| Command | Description |
|---------|-------------|
| `node` | Execute JS files or inline code (`-e`, `-p`) |
| `npm` | `install` (supports `--ignore-scripts`), `ci`, `update`, `uninstall`, `run`, `start`, `test`, `list`, `outdated`, `prune`, `rebuild`, `dedupe`, `init`, `view`, `audit`, `version` |
| `npx` | Execute npm package binaries |
| `pnpm`, `yarn` | Compatible argv, routed to the npm engine |
| `jsh` / `sh` | Interactive shell |
| `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch` | File utilities |
| `echo`, `pwd`, `which`, `env`, `export`, `cd` | Shell builtins |
| `head`, `tail`, `grep` | Text utilities |
| `git` | Version control (isomorphic-git) |

Anything else can be supplied by the host through
[`setShellExecutor`](#containersetshellexecutorexecutor--extension-same-realm-only).
