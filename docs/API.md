# @aspect/webcontainer API Reference

Drop-in replacement for `@webcontainer/api`. Run Node.js natively in the browser using a Rust/WASM kernel.

## Installation

```bash
npm install @aspect/webcontainer
```

## Quick Start

```ts
import { WebContainer } from '@aspect/webcontainer';

const container = await WebContainer.boot();

await container.mount({
  'index.js': {
    file: { contents: 'console.log("Hello from WebContainer!")' },
  },
});

const process = await container.spawn('node', ['index.js']);

const reader = process.output.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  console.log(value);
}
```

## Requirements

The page must be served with the following headers for cross-origin isolation:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

---

## WebContainer

The main entry point. Only one instance per page.

### `WebContainer.boot(options?)`

Boot a new WebContainer instance.

```ts
const container = await WebContainer.boot({
  coep: 'require-corp',     // 'require-corp' | 'credentialless' | 'none'
  workdirName: 'project',   // Name for the working directory
});
```

**Parameters:**
| Name | Type | Default | Description |
|------|------|---------|-------------|
| `coep` | `string` | `'require-corp'` | Cross-Origin-Embedder-Policy mode |
| `workdirName` | `string` | `'home'` | Working directory name |
| `forwardPreviewErrors` | `boolean \| 'exceptions-only'` | `false` | Forward iframe preview errors |

**Returns:** `Promise<WebContainer>`

**Throws:** If an instance is already booted. Call `teardown()` first.

---

### `container.fs`

The filesystem API. See [FileSystemAPI](#filesystemapi) below.

### `container.workdir`

The absolute path to the working directory (e.g., `/home/project`).

```ts
console.log(container.workdir); // '/home/project'
```

---

### `container.mount(tree, options?)`

Mount a file system tree into the container.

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

**Parameters:**
| Name | Type | Description |
|------|------|-------------|
| `tree` | `FileSystemTree \| Uint8Array \| ArrayBuffer` | Files to mount |
| `options.mountPoint` | `string` | Mount at a specific path (default: workdir) |

---

### `container.spawn(command, args?, options?)`

Spawn a new process.

```ts
// Run a script
const proc = await container.spawn('node', ['server.js']);

// Run npm install
const install = await container.spawn('npm', ['install']);
const exitCode = await install.exit;

// With options
const proc = await container.spawn('node', ['app.js'], {
  cwd: '/home/project/src',
  env: { NODE_ENV: 'production', PORT: 3000 },
  terminal: { cols: 80, rows: 24 },
});
```

**Parameters:**
| Name | Type | Description |
|------|------|-------------|
| `command` | `string` | Command to run (`node`, `npm`, `npx`, `jsh`, etc.) |
| `args` | `string[]` | Command arguments |
| `options.cwd` | `string` | Working directory |
| `options.env` | `Record<string, string \| number \| boolean>` | Environment variables |
| `options.output` | `boolean` | Capture output (default: `true`) |
| `options.terminal` | `{ cols, rows }` | Terminal dimensions for PTY mode |

**Returns:** `Promise<WebContainerProcess>`

---

### `container.export(path?, options?)`

Export the filesystem as a tree or binary.

```ts
// Export as FileSystemTree
const tree = await container.export();

// Export a subdirectory
const srcTree = await container.export('/home/project/src');
```

**Returns:** `Promise<FileSystemTree | Uint8Array>`

---

### `container.on(event, listener)`

Register an event listener. Returns an unsubscribe function.

```ts
const unsub = container.on('server-ready', (port, url) => {
  console.log(`Server ready at ${url}`);
  iframe.src = url;
});

// Later:
unsub();
```

**Events:**

| Event | Listener Signature | Description |
|-------|-------------------|-------------|
| `'server-ready'` | `(port: number, url: string) => void` | A server started listening |
| `'port'` | `(port: number, type: 'open' \| 'close', url: string) => void` | Port state changed |
| `'error'` | `(error: { message: string }) => void` | Runtime error |
| `'preview-message'` | `(message: unknown) => void` | Message from preview iframe |

---

### `container.teardown()`

Tear down the instance. Kills all processes, cleans up workers.

```ts
container.teardown();
// Can now boot a new instance
```

---

### `container.getPersistence(options?)`

Get the persistence manager for saving/restoring VFS state.

```ts
const persistence = container.getPersistence({ backend: 'indexeddb' });
await persistence.saveSnapshot();
```

See [PersistenceManager](#persistencemanager) below.

---

## FileSystemAPI

Available on `container.fs`. All paths are absolute.

### `fs.readFile(path, encoding?)`

```ts
// Read as Uint8Array
const bytes = await container.fs.readFile('/home/project/image.png');

// Read as string
const text = await container.fs.readFile('/home/project/index.js', 'utf8');
```

### `fs.writeFile(path, data, options?)`

```ts
await container.fs.writeFile('/home/project/hello.txt', 'Hello!');
await container.fs.writeFile('/home/project/data.bin', new Uint8Array([1, 2, 3]));
```

### `fs.readdir(path, options?)`

```ts
// List names
const names = await container.fs.readdir('/home/project');
// ['src', 'package.json', 'node_modules']

// With file types
const entries = await container.fs.readdir('/home/project', { withFileTypes: true });
for (const entry of entries) {
  console.log(entry.name, entry.isDirectory() ? 'dir' : 'file');
}
```

### `fs.mkdir(path, options?)`

```ts
await container.fs.mkdir('/home/project/src/components', { recursive: true });
```

### `fs.rm(path, options?)`

```ts
await container.fs.rm('/home/project/dist', { recursive: true, force: true });
```

### `fs.rename(oldPath, newPath)`

```ts
await container.fs.rename('/home/project/old.js', '/home/project/new.js');
```

### `fs.watch(path, options?, listener)`

```ts
const watcher = container.fs.watch('/home/project/src', (event, filename) => {
  console.log(`${event}: ${filename}`);
});

// Later:
watcher.close();
```

---

## WebContainerProcess

Returned by `container.spawn()`.

### Properties

| Property | Type | Description |
|----------|------|-------------|
| `exit` | `Promise<number>` | Resolves with exit code |
| `input` | `WritableStream<string>` | Writable stream for stdin |
| `output` | `ReadableStream<string>` | Readable stream for stdout/stderr |

### Methods

| Method | Description |
|--------|-------------|
| `kill()` | Terminate the process |
| `resize({ cols, rows })` | Resize the terminal |

### Reading output

```ts
const proc = await container.spawn('node', ['-e', 'console.log("hi")']);

// Option 1: Stream reader
const reader = proc.output.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  process.stdout.write(value);
}

// Option 2: Collect all output
let output = '';
const reader = proc.output.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  output += value;
}
```

### Writing to stdin

```ts
const proc = await container.spawn('node', ['-i']); // REPL
const writer = proc.input.getWriter();
await writer.write('1 + 1\n');
await writer.write('.exit\n');
await writer.close();
```

---

## Terminal Integration

Connect an xterm.js terminal (or any compatible emulator) to a process.

### `attachTerminal(terminal, process, options?)`

```ts
import { attachTerminal } from '@aspect/webcontainer';
import { Terminal } from 'xterm';

const terminal = new Terminal();
terminal.open(document.getElementById('terminal'));

const proc = await container.spawn('jsh');
const attachment = attachTerminal(terminal, proc, { clear: true });

// Detach when done
attachment.dispose();

// Or wait for process exit
const exitCode = await attachment.exit;
```

**Options:**
| Name | Type | Default | Description |
|------|------|---------|-------------|
| `clear` | `boolean` | `false` | Clear terminal before attaching |
| `autoDispose` | `boolean` | `true` | Auto-dispose when process exits |

### `ITerminal` interface

Any object implementing this interface works with `attachTerminal`:

```ts
interface ITerminal {
  onData(callback: (data: string) => void): { dispose(): void };
  onResize?(callback: (size: { cols: number; rows: number }) => void): { dispose(): void };
  write(data: string): void;
  readonly cols: number;
  readonly rows: number;
}
```

### `ANSI` helpers

```ts
import { ANSI } from '@aspect/webcontainer';

terminal.write(ANSI.eraseScreen);           // Clear screen
terminal.write(ANSI.bold + 'Hello' + ANSI.reset);  // Bold text
terminal.write(ANSI.green + 'OK' + ANSI.reset);    // Green text
terminal.write(ANSI.cursorTo(0));           // Move to column 0
```

---

## PersistenceManager

Save and restore VFS state across sessions using IndexedDB or OPFS.

```ts
const persistence = container.getPersistence({
  backend: 'indexeddb',  // or 'opfs'
  name: 'my-project',
  maxStorage: 50 * 1024 * 1024, // 50MB
});
```

### `saveSnapshot()`

Save the entire VFS state.

```ts
await persistence.saveSnapshot();
```

### `restoreSnapshot()`

Restore VFS from the latest snapshot. Returns `true` if a snapshot was found.

```ts
const restored = await persistence.restoreSnapshot();
if (!restored) {
  // No previous state — mount fresh files
  await container.mount(defaultFiles);
}
```

### `persistFile(path)` / `restoreFile(path)`

Incremental file-level persistence.

```ts
await persistence.persistFile('/home/project/src/app.js');
await persistence.restoreFile('/home/project/src/app.js');
```

### `clear()`

Clear all persisted data.

### `getUsage()`

```ts
const { bytes, formatted } = await persistence.getUsage();
console.log(`Storage used: ${formatted}`); // "2.3 MB"
```

---

## Performance

### `precompileKernel(wasmUrl)`

Pre-compile the WASM kernel for faster boot.

```ts
import { precompileKernel } from '@aspect/webcontainer';

// Call early, before user interaction
precompileKernel('/wasm/kernel_bg.wasm');

// Later, boot() will use the cached module
const container = await WebContainer.boot();
```

---

## FileSystemTree Types

```ts
// File with string contents
const file: FileNode = {
  file: { contents: 'console.log("hi")' },
};

// File with binary contents
const binary: FileNode = {
  file: { contents: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
};

// Directory
const dir: DirectoryNode = {
  directory: {
    'index.js': { file: { contents: '...' } },
    'lib': {
      directory: {
        'utils.js': { file: { contents: '...' } },
      },
    },
  },
};

// Symlink
const link: SymlinkNode = {
  file: { symlink: '../shared/config.js' },
};
```

---

## Supported Commands

| Command | Description |
|---------|-------------|
| `node` | Execute JavaScript files or inline code (`-e`, `-p`) |
| `npm` | Package manager (`install`, `run`, `start`, `npx`) |
| `npx` | Execute npm package binaries |
| `jsh` / `sh` / `bash` | Interactive shell |
| `cat`, `ls`, `cp`, `mv`, `rm` | File utilities |
| `mkdir`, `touch`, `head`, `tail` | File utilities |
| `echo`, `pwd`, `which`, `env` | Shell builtins |
| `cd`, `export` | Shell builtins |
| `grep` | Pattern matching |

Shell features: pipes (`|`), redirects (`>`, `>>`), chaining (`&&`, `||`, `;`), variable expansion (`$VAR`), glob patterns.
