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
| `@dyspel/webcontainer` | `WebContainer`, `auth`, `configureAPIKey`, the preview utilities, all types, and the extensions on this page (`createContainerTools` and the adapters included) |
| `@dyspel/webcontainer/utils` | `reloadPreview`, `isPreviewMessage`, `PreviewMessageType` |
| `@dyspel/webcontainer/connect` | `setupConnect` |
| `@dyspel/webcontainer/node` | **extension** — `bootNode`, `precompileNodeKernel`, `startMcpStdioServer`. See `packages/webcontainer/NODE.md` |
| `@dyspel/webcontainer/mcp` | **extension** — `createMcpServer`, `connectMcpPort`, `serveMcpStdio`. See [Tools for models](#tools-for-models--extension) |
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
| `observePreviews` | `boolean \| { bufferSize?: number; playwright?: boolean }` | `false` | **extension** — observe preview pages from the start; see [Observing previews](#observing-previews--extension) |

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

### `container.exec(command, args?, options?)` — extension

Run a command and resolve with what happened, as plain data: the exit code
(or the signal when it was killed), stdout and stderr apart, how long it
took, the files it changed, the ports it opened and the errors in its
output. Meant for programs that act on the result, such as an AI agent
behind a tool schema: the result is JSON-serializable and survives
`structuredClone`.

```ts
const build = await container.exec('npm run build');
if (build.exitCode !== 0) {
  for (const e of build.errors) console.log(`${e.file}:${e.line}:${e.column} ${e.message}`);
}

const tsc = await container.exec('npx', ['tsc', '--noEmit'], { cwd: 'app', timeout: 60_000 });

// A dev server: return when it listens; it keeps running.
const dev = await container.exec('npm run dev', { waitForPort: true, timeout: 120_000 });
console.log(dev.ports[0].url);
dev.process!.kill();
const final = await dev.process!.result;
```

With `args` (an array, even an empty one) the program starts directly, as
with `spawn`. Without, `command` is a shell command line run by `sh -c`, as
Node's `child_process.exec` runs it.

| Option | Type | Description |
|--------|------|-------------|
| `cwd` | `string` | Working directory: absolute, or relative to the workdir. Defaults to the workdir |
| `env` | `Record<string, string \| number \| boolean>` | Environment variables, added to the defaults |
| `timeout` | `number` | Kill the process after this many milliseconds. With `waitForPort`, the limit is for the port to open |
| `signal` | `AbortSignal` | Kill the process when the signal aborts |
| `stdin` | `string` | Written to stdin. stdin is then closed, as for `< /dev/null`, so a program that prompts gets end-of-input instead of waiting |
| `waitForPort` | `boolean \| number` | Resolve when a port opens (`true`: any; a number: that one), leaving the process running. If the process exits first, the result is the ordinary one |
| `includeNodeModules` | `boolean` | Report changes under `node_modules` too. Default `false` |
| `maxOutput` | `number` | Characters of stdout, and of stderr, kept from the end. Default 1 MiB |
| `color` | `boolean` | Keep terminal colour codes in stdout and stderr. Default `false`: they are removed |

**Returns:** `Promise<ExecResult>`

| Field | Type | Description |
|-------|------|-------------|
| `exitCode` | `number \| null` | `null` when the process was killed or is still running |
| `signal` | `string \| null` | `'SIGTERM'` when it was killed (timeout, `signal`, `process.kill()`) |
| `timedOut` | `boolean` | Killed because `timeout` ran out |
| `running` | `boolean` | `waitForPort` returned with the process still running |
| `stdout`, `stderr` | `string` | Each stream on its own |
| `durationMs` | `number` | From start to exit, or to the port opening |
| `files` | `{ created, modified, deleted }` | Workdir-relative paths of the files changed during the run, sorted |
| `ports` | `{ port, url, open }[]` | Ports opened during the run; `open` is whether it still was when the result was made |
| `errors` | `ExecError[]` | Errors read out of stdout and stderr, see [`parseErrors`](#parseerrorstext-options--extension) |
| `truncated` | `{ stdout, stderr }` | Whether the start of a stream was dropped to keep `maxOutput` |
| `process` | `{ kill(), result }` | Only when `running`. Not enumerable, so `JSON.stringify` leaves it out. `result` resolves with the final result, counted from the start of the run |

How the fields are found:

- **Files.** The writes JavaScript makes (the node runtime's `fs`, worker
  threads, npm, git, `container.fs`) are seen one by one as they reach the
  kernel; each file is hashed just before its first change and again at the
  end, so rewriting the same bytes, or making a file and removing it again,
  reports nothing. The shell's own commands (`>`, `rm`, `cp`, `mv`, …),
  `npm_install` and `mount` are covered by hashing the tree before and after
  each such call. Directories are not listed, only the files in them.
  `node_modules` is skipped unless `includeNodeModules` is set, and `.git`
  always is.
- **Ports** come from the container's `port` events.
- Files and ports are the container's, not the process's: a change or a
  server from something else running at the same time is counted too.

In the isolated sandbox the command runs inside the guest, next to its
kernel; only preview URLs are rebuilt on the host origin.

---

### `parseErrors(text, options?)` — extension

The error reader `exec()` uses, exported on its own. Pure: it reads text and
returns `ExecError[]`, in the order the errors appear, each reported once.

```ts
import { parseErrors } from '@dyspel/webcontainer';

parseErrors("src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.");
// [{ file: 'src/a.ts', line: 3, column: 7, message: "Type 'string' …", kind: 'typescript', code: 'TS2322' }]
```

| `ExecError` field | Description |
|-------------------|-------------|
| `file?` | The file the error points at: workdir-relative when inside the workdir (`wc:///…`, `file://…` and absolute paths included), as printed otherwise |
| `line?`, `column?` | 1-based. esbuild, Vite and Rollup print 0-based columns; they are moved up by one |
| `message` | The error text, e.g. `TypeError: x is not a function` |
| `kind?` | `'node'`, `'typescript'`, `'esbuild'`, `'vite'` or `'npm'` |
| `code?` | `TS2322`, `ERR_MODULE_NOT_FOUND`, `E404`, … |

Recognised: Node/V8 uncaught errors (placed at the first stack frame outside
`node:` internals and `node_modules`, or at the `file:line` header Node prints
above a `SyntaxError`); `tsc` in both its one-line `file(l,c): error TSxxxx`
and `--pretty` `file:l:c - error TSxxxx` forms; esbuild's `✘ [ERROR]` blocks
and one-line `file:l:c: ERROR:`; Vite's `[vite:…]` / `[plugin:…]` errors and
`[vite] Internal server error:` with their `File:` line; one error per block
of `npm ERR!` / `npm error` lines. Colour codes are removed first.

| Option | Description |
|--------|-------------|
| `workdir` | Paths under it are made relative to it. Default `/home/project` |
| `cwd` | What relative paths in the text are relative to. Default: `workdir` |

`stripAnsi(text)`, which removes terminal colour and cursor codes, is
exported too.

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
| `'preview-log'` | `(record: PreviewLogRecord) => void` | **extension** — a preview page logged, threw or made a request; see [Observing previews](#observing-previews--extension) |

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

### Checkpoints and forks — extension

Save the whole filesystem, roll it back, see what changed, or start an
independent copy. For agents that try something and undo it, or try several
fixes at once. Same API in both isolation modes; every result is plain JSON.

```js
const clean = await container.snapshot({ label: 'after install' });
await container.fs.writeFile('src/App.jsx', attempt);
const { added, modified, deleted } = await container.diff(clean.id);
if (!(await testsPass())) await container.restore(clean.id);

// Three attempts in parallel, each in its own container.
const forks = await Promise.all([1, 2, 3].map(() => container.fork({ from: clean.id })));
```

**Cost.** The kernel's filesystem is copy-on-write. A snapshot or fork
shares every inode and every file's bytes with the live tree, so it is O(1)
in time and memory, whatever the size of `node_modules`; a later write
copies only the inode it touches (never the bytes of files it does not
replace). Keeping a snapshot costs memory in proportion to what changed
after it. `diff` and `restore` skip everything the two versions share, so
they cost O(changed paths). Measured on a vite + react + typescript install
(3,493 files, 54 MB, `tests/snapshots-cost.test.ts`): snapshot 0.26 ms,
fork 0.12 ms, diff or restore after a one-file edit under 3 ms, restore of
all of `node_modules` after `rm -rf` 10 ms; 50 snapshots and 10 forks grew
WASM memory by nothing. One full `export()` of the same tree takes 440 ms
and grows memory by 166 MB.

**Memory.** WASM memory only grows. Delete snapshots you are done with:
`deleteSnapshot()` releases what only that snapshot held, and later writes
reuse the space. A torn-down fork's share is released when it is garbage
collected.

#### `container.snapshot(options?)`

Snapshot the whole filesystem (not only the workdir: `/tmp` and global
installs too). Running processes are not part of it.

| Option | Description |
|--------|-------------|
| `label` | A name shown by `listSnapshots()` |

Resolves to a `SnapshotInfo`: `{ id, label?, createdAt, inodes }`. `id` is a
string such as `"snap-3"`; methods that take an id also accept the bare
number. Ids are never reused in a container.

#### `container.restore(id)`

Roll the filesystem back to snapshot `id`, which stays available. Resolves
to `{ id, added, modified, deleted }`, counts of the paths the restore
changed (over the whole filesystem). Rejects with `ENOENT` for an unknown
id.

Restore does not need the container to be idle:

- **Running processes keep running** and see the restored tree from their
  next filesystem call, as they would a `git checkout` under them. What
  they hold in memory is not rolled back: modules already loaded stay
  loaded, and an open file descriptor keeps its buffered bytes and writes
  them to its path, in the restored tree, when it flushes. An `npm install`
  still running keeps writing. Stop processes first when that matters.
- **Watchers hear about it.** Every changed path fires `fs.watch`
  listeners, those on `container.fs` and those inside processes, so a
  running dev server reloads what the restore changed: `rename` for a path
  that appeared or went, `change` for one whose contents changed.
- The registry metadata cache is kept (it does not come from the
  filesystem); what the container had learnt by reading the filesystem
  (`node_modules/.bin` shim targets) is dropped.

#### `container.diff(id, options?)`

What changed in the workdir since snapshot `id`: `{ added, modified,
deleted }`, each a sorted list of paths relative to the workdir. A directory
that appeared or went is listed with everything under it. `modified` means
different bytes, symlink target, kind or mode; a timestamp alone is not a
change, and neither is writing a file's own bytes back. A rename shows as a
delete and an add.

| Option | Description |
|--------|-------------|
| `path` | Only changes at or under this path (workdir-rooted, as `fs.*`) |

#### `container.listSnapshots()`

Every snapshot this container holds, oldest first, as `SnapshotInfo[]`.

#### `container.deleteSnapshot(id)`

Forget a snapshot. Resolves `true`, or `false` when there was none.

#### `container.fork(options?)`

A new, independent container whose filesystem starts as this one's, or as
snapshot `from`'s. Resolves to the same kind of container (`WebContainer`,
or `IsolatedWebContainer` from the isolated proxy).

| Option | Description |
|--------|-------------|
| `from` | Start from this snapshot instead of the current filesystem |

- **Only the filesystem is copied.** The fork starts with no processes, no
  open ports and no snapshots. Its servers have a port space of their own,
  so origin and fork can both listen on 5173.
- **Preview URLs.** A fork has no Service Worker of its own, so in a browser
  its servers cannot be reached through `previewUrl()`. On Node, serve it
  with `startNodePreviewServer(fork)`.
- **Isolation.** An isolated container's forks run in its sandbox iframe
  (the guest forks there, O(1)), each on a channel of its own. The iframe
  stays until the container and all its forks are torn down.
- Forks are not limited to one per page. `fs.watch` events are delivered
  realm-wide, so a write in one container also wakes watchers in another
  container in the same realm; they read their own, unchanged files.
- Tear a fork down with `teardown()`; the original is unaffected.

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

## Observing previews — extension

Methods for checking the app a guest server serves, the way a person would
with the browser's devtools: request a route, read the page's console and
network log, its DOM, and a screenshot. They exist on `WebContainer` and on
`IsolatedWebContainer` with the same signatures. Every result is plain JSON.
Failures reject with a `PreviewObserveError`: check its `code`.

| `code` | Meaning |
|--------|---------|
| `ERR_PREVIEW_NO_SERVER` | Nothing listens on the port |
| `ERR_PREVIEW_TIMEOUT` | The server or the page did not answer in time |
| `ERR_PREVIEW_ABORTED` | The server closed the connection without answering |
| `ERR_PREVIEW_UNAVAILABLE` | No browser to load the page in: Node without Playwright |
| `ERR_PREVIEW_NOT_INSTRUMENTED` | The page has no observer script: it loaded before observation was on, is not HTML, or its CSP blocks inline scripts |
| `ERR_PREVIEW_CAPTURE` | The page could not produce the DOM or the image |
| `ERR_PREVIEW_BAD_ARGUMENT` | Bad port, path, selector, size or scale |
| `ERR_PREVIEW_TORN_DOWN` | The container was torn down |

A `path` is a path and query inside the server (`'/'`, `'/about?x=1'`); a
whole preview URL is accepted too and its `/_container/<port>` prefix dropped.

### `container.fetchPreview(port, path?, init?)`

Request a route from the host side. The request goes straight into the
container's network bridge, the same one the Service Worker and
`startNodePreviewServer` use: no iframe, no Service Worker, and it works on
Node. The body is what the server sent; no preview scripts are added.

| `init` | Type | Default | |
|--------|------|---------|-|
| `method` | `string` | `'GET'` | |
| `headers` | `Record<string, string>` | — | The bridge adds `host: localhost:<port>` |
| `body` | `string \| Uint8Array` | — | Ignored for GET and HEAD |
| `timeoutMs` | `number` | `30000` | |
| `maxBodyBytes` | `number` | 10 MiB | Longer bodies are cut, `truncated: true` |

```ts
const r = await container.fetchPreview(5173, '/api/todos');
// { port: 5173, path: '/api/todos', method: 'GET', status: 200, statusText: 'OK',
//   headers: { 'content-type': 'application/json' }, bodyEncoding: 'text',
//   body: '[...]', bodyBytes: 312, truncated: false, durationMs: 4.2 }
```

`headers` names are lower-cased; `Set-Cookie` values are in `setCookie:
string[]`. The body is text when the content type is textual (or, without
one, when it is valid UTF-8) and base64 otherwise (`bodyEncoding`). gzip and
deflate bodies are decoded. `notes` says when something was done to the body.

### `container.openPreview(port, path?, options?)`

Load a route in a page the container observes and wait for its load event.
In a browser this is a hidden iframe on the host page (in the viewport but
invisible and click-through: off-screen frames may be throttled); on Node it
is a page in headless Chromium (see [On Node](#on-node)). The page stays open
until `closePreview(port)`, the next `openPreview` of the port, or teardown.

| Option | Default | |
|--------|---------|-|
| `width`, `height` | `1280`, `800` | Viewport size |
| `timeoutMs` | `30000` | |
| `settleMs` | `300` | Extra wait after the load event |

**Returns:** `{ port, path, url, title, loadMs, instrumented, width, height, backend: 'iframe' | 'playwright' }`.
`instrumented: false` means the page has no observer script (a JSON route,
or a CSP that blocks inline scripts): logs and DOM are not available for it.

### `container.closePreview(port)`

Remove the page `openPreview` opened. Resolves when there is none.

### `container.previewLogs(port, options?)`

The records of the preview pages of `port`, oldest first. Pages the embedder
shows are included in a browser, as long as they loaded after observation
was turned on. The first call turns observation on when it was off; to have
the embedder's previews from their first load, boot with
`observePreviews: true`.

| Option | | |
|--------|-|-|
| `since` | `number` | Only records with a larger `seq`: pass the previous `lastSeq` |
| `kinds` | `('console' \| 'error' \| 'network' \| 'page')[]` | |
| `levels` | `('log' \| 'info' \| 'warn' \| 'error' \| 'debug' \| 'trace')[]` | Console records of these levels only |
| `limit` | `number` (default 500) | At most this many; `hasMore` says if there are more |
| `tail` | `number` | Instead: the newest `tail` records |

**Returns:** `{ port, records, lastSeq, hasMore, dropped, capturing, reason? }`.
`dropped` counts records lost because a buffer was full (1000 per port by
default, `observePreviews: { bufferSize }`). Each record has `seq`, `port`,
`pageId` (one page load), `pageUrl`, `source` (`'page'` or `'playwright'`),
`time` (ms since the epoch) and one of these shapes:

| `kind` | Fields |
|--------|--------|
| `'console'` | `level`, `text` (arguments formatted as the console does, `%s`/`%d`/`%o` included), `location?: { url, line, column }` of the call |
| `'error'` | `errorType: 'uncaught' \| 'unhandledrejection'`, `message`, `stack?`, `location?` |
| `'network'` | `initiator: 'fetch' \| 'xhr' \| 'resource' \| 'navigation'`, `resourceType?`, `method`, `url`, `status` (`null`: no response, or the browser does not say), `failed` (network error or status ≥ 400), `error?`, `durationMs`, `size?` |
| `'page'` | `event: 'start' \| 'domcontentloaded' \| 'load' \| 'unload'`, `title?` |

`fetch` and XHR durations run to the response headers, resources to the end
of the body, `navigation` to the load event. `container.on('preview-log',
record => …)` delivers the same records as they arrive.

### `container.previewDom(port, path?, options?)`

The live DOM of a preview page, serialized after its scripts ran. With
`path`, that route is loaded first (as `openPreview`); without it, the page
already open for the port is read, and `/` is opened when there is none.

| Option | | |
|--------|-|-|
| `selector` | `string` | Only the matching elements, joined with newlines |
| `text` | `boolean` | `innerText` instead of HTML |
| `maxLength` | `number` (default 1 000 000) | Cut the content (`truncated`) |
| `frame` | `HTMLIFrameElement` | Browser: read this preview iframe of yours instead |
| `width`, `height`, `timeoutMs`, `settleMs` | | As `openPreview`, when a page is loaded |

**Returns:** `{ port, url, title, readyState, format: 'html' | 'text', selector, matched, content, length, truncated }`.

### `container.screenshotPreview(port, path?, options?)`

A PNG of a preview page. Same page selection as `previewDom`; a different
`width`/`height` resizes the open page first.

| Option | | |
|--------|-|-|
| `width`, `height` | `number` | Viewport size, default the open page's or 1280 × 800 |
| `fullPage` | `boolean` | The whole scrollable page (up to 16 384 px tall) |
| `scale` | `number` (default 1, at most 4) | Device pixel ratio of the image |
| `frame`, `timeoutMs`, `settleMs` | | As `previewDom` |

**Returns:** `{ port, url, title, mimeType: 'image/png', data, width, height, renderer, fidelity, notes }`,
`data` being the PNG in base64.

How the image is made, and how faithful it is:

- **Browser** (`renderer: 'dom-svg'`, `fidelity: 'approximate'`). A host page
  cannot read the pixels of a frame, so the page draws itself: the observer
  script clones the rendered tree with each element's computed style inlined,
  `::before`/`::after` as generated rules, images, CSS backgrounds and
  same-origin web fonts as data URLs, canvases as images, and has the
  browser render that inside an SVG `foreignObject` onto a canvas. Layout,
  colours, text and images come out as the page shows them. Not shown:
  iframe and video content (empty boxes), WebGL that does not keep its
  drawing buffer, cross-origin images and fonts (blank, or fallback fonts),
  scroll positions inside scrolled elements, and pages over 8000 elements
  (cut). `notes` lists what applies to the page at hand.
- **Node with Playwright** (`renderer: 'playwright'`, `fidelity: 'pixels'`):
  a real Chromium screenshot.

For pixel-exact images in a browser, load `previewUrl(port)` in a browser
you drive from outside (Playwright, Puppeteer).

### On Node

`bootNode()` has no DOM. `fetchPreview` works as everywhere. When the
optional `playwright` package is installed (with Chromium: `npx playwright
install chromium`), `openPreview`, `previewDom`, `screenshotPreview` and
`previewLogs` use headless Chromium: requests to `localhost:<port>` are
answered by the container's bridge (HTML gets the `setPreviewScript`
scripts), other origins go to the network, and console, page errors and
requests come from Playwright's events. WebSockets of the page are not
forwarded, and `scale` is not applied (device scale factor 1). Without Playwright, or with `observePreviews: { playwright: false
}`, those methods reject with `ERR_PREVIEW_UNAVAILABLE`, and `previewLogs`
answers with `capturing: false` and a `reason`. Playwright is never a
dependency of the package.

### Security

The observer script runs in the preview page and gets nothing from the host
but requests: it posts records and answers `ping`, `dom` and `screenshot`
requests, only from its parent window. The host rebuilds each record and
answer field by field with size limits, accepts records only from its own
hidden pages or from pages of the preview origin, and takes an answer only
from the window it asked. A guest page can therefore hand the host bounded
strings and numbers, and can spoof or flood log records of its own port, but
cannot reach the container or the host through the observer.

Preview pages themselves are another matter. With the default `'path'`
preview URLs they are served on the host page's origin, so guest code in a
preview page, in an iframe the embedder shows or in a hidden page
`openPreview` creates, has that origin's access (cookies, storage, the host
DOM through `window.parent`). The sandbox of the isolated boot does not
cover preview pages. Calling these methods in a browser loads guest pages
the same way showing a preview does: when guest code is untrusted, serve
previews from another origin (`previewUrlFormat: 'subdomain'`; the observer
works across origins), or observe from Node.

---

## Tools for models — extension

Tool definitions, a dispatcher, provider adapters and an MCP server, so a
model can drive a container with no glue code. Everything works in a
browser and on Node and adds no dependency.

```ts
import { createContainerTools } from '@dyspel/webcontainer';

const toolset = createContainerTools(container);   // WebContainer, IsolatedWebContainer, bootNode()
toolset.tools;                                      // ToolDefinition[]: name, title, description, inputSchema, annotations
const result = await toolset.call('read_file', { path: 'src/App.tsx' });
// { content: [{ type: 'text', text: '[src/App.tsx: lines 1-42 of 42]\n…' }], isError: false, structuredContent: {…} }
```

`call(name, args, { signal? })` never throws. It validates `args` against the
tool's schema, runs the tool and resolves to a `ToolResult`: `content` is an
array of `{ type: 'text', text }` and `{ type: 'image', data, mimeType }`
items (the MCP shape), `isError` marks a failure the model should act on,
and `structuredContent` holds the same result as data. A failure's text is
`{ "error": { "code", "message", "hint"? } }`: `INVALID_ARGUMENTS` (with
each problem's path), `UNKNOWN_TOOL`, `ENOENT`, `PATCH_FAILED`,
`ERR_PREVIEW_NO_SERVER`, … Text past `maxOutputChars` is cut in the middle,
marked `[... N characters omitted ...]`. Paths are relative to the project
root; `/src/a.ts` and the absolute workdir path are accepted too, and `..`
cannot leave the project.

| Tool | What it does |
|------|--------------|
| `exec` | Run a shell command line (or a program with `args`): exit code, stdout and stderr apart, files changed, ports, parsed errors. `waitForPort` returns when a server listens and leaves it running, with a `process` id |
| `stop_process` | Kill a process `exec` left running and return its final result |
| `read_file` | A text file's lines (`startLine`, `lineCount`, optional line numbers; 2000 lines by default, with `nextStartLine` when there is more). PNG/JPEG/GIF/WebP files come back as images; other binary files are described |
| `write_file` | Create or replace a file (parents made); `encoding: 'base64'` for binary |
| `apply_patch` | Apply a unified diff or a `*** Begin Patch` block; see below |
| `list_files` | Recursive, sorted listing (directories end in `/`), include/exclude globs, `maxDepth`, `limit`; `node_modules` and `.git` are shown but not entered |
| `search` | Literal or regex search: `file:line:column: text`, include/exclude globs, `maxResults`; skips `node_modules`, `.git` and binary files |
| `fetch_preview` | `fetchPreview`: status, headers, body (images as images) |
| `preview_logs` | `previewLogs`: console, errors, network, page records; `since` for new ones |
| `preview_dom` | `previewDom`: the rendered DOM, a selector's elements, or text |
| `screenshot_preview` | `screenshotPreview`: the PNG as an image, with renderer and fidelity |
| `snapshot`, `restore`, `diff`, `list_snapshots`, `delete_snapshot` | The checkpoint methods |
| `fork`, `discard_fork` | Fork the container; the fork's id (`"fork-1"`) goes in any other tool's `container` argument |

**Forks and processes through stateless calls.** A tool call carries only
JSON, so the toolset keeps the live objects and hands out ids: `fork`
returns `{ container: "fork-1" }`, and every tool but `stop_process` and
`discard_fork` takes an optional `container` (`"main"` by default) naming
where to act; `exec` with `waitForPort` returns `process: "proc-1"` for
`stop_process`. `discard_fork` tears a fork down; `toolset.dispose()` kills
what is left running and tears down every fork. At most `maxForks` (8) at once.

**apply_patch.** Reads `git diff` output (any number of files; `--- a/x` /
`+++ b/x`, `/dev/null` for new and deleted files, `diff --git` headers with
`new file mode`, `deleted file mode`, `rename from/to`, `copy from/to`,
quoted paths, `\ No newline at end of file`) and the `*** Begin Patch` format
(`*** Add File:`, `*** Update File:`, `*** Move to:`, `*** Delete File:`,
`@@ anchor` lines, `*** End of File`). Prose and code fences around the
patch are ignored. A hunk is placed at its stated line or the nearest place
its context and removed lines match, then ignoring trailing whitespace,
then any whitespace, then with up to two context lines dropped at each end
(fuzz); line counts in `@@` headers may be wrong. The file's line endings
(LF or CRLF) and final newline are kept. All or nothing: when any hunk fails,
no file is written and the error lists each failed hunk with the lines it
expected and the closest place in the file (`closest: { line, matching, of,
actual }`). The engine is exported on its own as `applyPatch(patch, { read })`
and `parsePatch(patch)`. Binary patches are refused.

| Option | Default | |
|--------|---------|-|
| `tools` / `exclude` | all / none | Choose tools by name |
| `readOnly` | `false` | Only tools that change nothing |
| `maxOutputChars` | `40000` | Text per result |
| `execTimeoutMs` / `maxExecTimeoutMs` | `120000` / `600000` | exec's default timeout, and the most a call may ask for |
| `ignoredDirs` | `['node_modules', '.git']` | Not entered by `list_files` and `search` |
| `maxForks` | `8` | `0` leaves `fork` out |

Tools whose methods a container lacks are left out (the container is
duck-typed: `fs` and `exec` are required, the rest optional). On Node
without Playwright the browser tools answer `ERR_PREVIEW_UNAVAILABLE` with a
hint to use `fetch_preview`.

### With the Anthropic API

```ts
import Anthropic from '@anthropic-ai/sdk';
import { createContainerTools, toAnthropicTools, runAnthropicToolUses } from '@dyspel/webcontainer';

const client = new Anthropic();
const toolset = createContainerTools(container);
const tools = toAnthropicTools(toolset.tools);      // { name, description, input_schema }
const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'Make the tests pass.' }];

for (;;) {
  const reply = await client.messages.create({ model: 'claude-opus-5-5', max_tokens: 16000, tools, messages });
  messages.push({ role: 'assistant', content: reply.content });
  if (reply.stop_reason !== 'tool_use') break;
  // tool_result blocks, screenshots as image blocks, is_error on failures.
  messages.push({ role: 'user', content: await runAnthropicToolUses(toolset, reply.content) });
}
```

`toAnthropicToolResult(toolUseId, result)` converts one result.

### With OpenAI

`toOpenAITools(toolset.tools)` gives Chat Completions function tools
(`{ type: 'function', function: { name, description, parameters } }`);
`toOpenAITools(tools, { api: 'responses' })` the Responses API's. Run a call
with `callOpenAITool(toolset, toolCall)`, which parses its JSON `arguments`
(either API's shape) and returns `{ id, result }`. Answer it with
`toOpenAIChatToolMessages(id, result)` (a `tool` message, plus a `user`
message carrying any image, since tool messages take text only) or
`toOpenAIResponsesOutput(id, result)` (a `function_call_output` with
`input_text` / `input_image` parts).

### MCP: `@dyspel/webcontainer/mcp`

`createMcpServer(container, options?)` answers Model Context Protocol
JSON-RPC messages with the same tools; it has no transport of its own and
no Node imports.

```ts
import { createMcpServer, connectMcpPort } from '@dyspel/webcontainer/mcp';

const server = createMcpServer(container, { name: 'my-app', version: '1.0.0' });
const reply = await server.handle(message);    // a response, an array for a batch, or null
connectMcpPort(server, port);                  // a MessagePort, Worker, WebSocket or ws socket
```

| Implemented | |
|-------------|-|
| Protocol revisions | `2026-07-28` (no handshake: each request carries `io.modelcontextprotocol/protocolVersion` and `…/clientCapabilities` in `params._meta`; results carry `resultType` and `…/serverInfo`), and the initialize-based `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` (negotiated by `initialize`, per server instance; an unknown version gets `2025-11-25`) |
| Methods | `server/discover`, `initialize`, `ping`, `tools/list`, `tools/call`; notifications `notifications/initialized`, `notifications/cancelled` (stops the call; `exec` kills its process; no response is sent) |
| Results | `content` with `text` and `image` items, `isError`, `structuredContent` (2025-06-18 and later); tools with `title` and `annotations` (`readOnlyHint`, `destructiveHint`, …) where the revision has them |
| Errors | `-32700`, `-32600`, `-32601` (unknown method), `-32602` (unknown tool, bad params, a request with no version before `initialize`), `-32022` (unsupported version, with `data.supported`), `-32603` |
| Not implemented | resources, prompts, completion, logging, subscriptions and `notifications/tools/list_changed` (the tool list is fixed: `listChanged: false`), tasks, elicitation, progress, pagination (one page), and the Streamable HTTP transport (wire `server.handle` to your own endpoint) |

Use one `createMcpServer` per connection when clients use `initialize`,
since the negotiated version belongs to the connection. `serveMcpStdio(server,
{ input, output })` serves newline-delimited JSON, handling requests
concurrently. `server.close()` cancels calls in flight and disposes of the
toolset. Option `afterToolCall(name, result)` runs after each call.

### `webcontainer-mcp`: a stdio server on Node

```
npx -p @dyspel/webcontainer webcontainer-mcp --dir ./my-app
```

boots a container with `bootNode()`, loads the directory into it
(`node_modules` and `.git` skipped; run `npm install` in the container) and
serves MCP over stdin/stdout until stdin closes. Without `--persist` the
container is a sandbox and your files are not touched; with it, the file
changes of each tool call are written back to the directory (found by
diffing against a snapshot labelled `mcp-disk-sync`, which `list_snapshots`
shows; `node_modules` and `.git` are not written). The browser tools are
offered only when Playwright is installed. Other options: `--read-only`,
`--tools a,b`, `--exclude a,b`, `--no-forks`, `--no-browser`,
`--include-node-modules`, `--exec-timeout <ms>`, `--max-output <chars>`.
In an MCP client's configuration (Claude Desktop, Claude Code, Cursor, …):

```json
{
  "mcpServers": {
    "webcontainer": {
      "command": "npx",
      "args": ["-y", "-p", "@dyspel/webcontainer", "webcontainer-mcp", "--dir", "/path/to/project", "--persist"]
    }
  }
}
```

The pieces are exported from `@dyspel/webcontainer/node`:
`startMcpStdioServer(options)`, `loadDirectory(dir)` (a `FileSystemTree` for
`mount`) and `createDirectorySync(container, dir)`.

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
