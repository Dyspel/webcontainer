# @dyspel/webcontainer

[![npm version](https://img.shields.io/npm/v/@dyspel/webcontainer?label=npm)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![downloads](https://img.shields.io/npm/dm/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![license](https://img.shields.io/npm/l/@dyspel/webcontainer)](https://github.com/Dyspel/webcontainer/blob/main/LICENSE)
[![types included](https://img.shields.io/npm/types/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![unpacked size](https://img.shields.io/npm/unpacked-size/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer?activeTab=code)

**Run Node.js, npm and a shell inside a web page, or inside your own Node.js process.** A virtual filesystem, processes, `npm install`, dev servers and a terminal, on a Rust/WASM kernel, with the API of [`@webcontainer/api`](https://webcontainers.io/).

![An IDE built on @dyspel/webcontainer: a file tree, an editor, and a terminal running npm start inside the container](https://raw.githubusercontent.com/Dyspel/webcontainer/main/examples/full-ide/screenshot.png)

- **A Node.js environment**: CommonJS and ES modules, the built-in modules, `process`, streams, `http` servers, `child_process`, `worker_threads`
- **npm**: `npm install`, `npm run` and `npx` against the public registry; Vite, Next.js, Astro, SvelteKit, Remix and Qwik dev servers run inside it (Nuxt builds and serves its build; its dev server does not render pages yet)
- **A shell**: `jsh`, with pipes, redirects, `&&`/`||`, variables, globs and the everyday commands
- **Sandboxed by default**: in a browser the container runs in an opaque-origin iframe, away from your page's cookies, storage and DOM
- **Preview URLs** for servers running in the container, through a service worker
- **Works in Node.js too**: the same API in a server process, with real ports for previews
- **Small**: the kernel is about 200 KB gzipped

This is an independent project, not affiliated with, endorsed by or supported by StackBlitz, the makers of WebContainers and `@webcontainer/api`. It is a release candidate: what works, what does not, and the test behind each claim are in the [capability matrix](https://github.com/Dyspel/webcontainer/blob/main/docs/CAPABILITY-MATRIX.md).

**Contents:** [Install](#install) · [Try it in 10 seconds](#try-it-in-10-seconds) · [Quick start](#quick-start) · [Examples](#examples) · [Example apps](#example-apps) · [Using it in a web app](#using-it-in-a-web-app) · [Node.js](#nodejs) · [API at a glance](#api-at-a-glance) · [What does not work yet](#what-does-not-work-yet) · [Documentation](#documentation)

## Install

```bash
npm install @dyspel/webcontainer
```

It runs in current Chrome, Edge and Firefox, and in Node.js 20.16 or later.

## Try it in 10 seconds

The package comes with a `webcontainer` command and runnable examples.

```bash
npx webcontainer                 # a shell inside a new container: try ls, node -v, npm install ms
npx webcontainer examples        # list the examples
npx webcontainer example 3       # run one: this one installs a package from npm inside the container
```

The examples are plain files you can read, copy and change, in `node_modules/@dyspel/webcontainer/examples/`:

| | Example | What it shows |
|---|---|---|
| 1 | [`01-hello.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/01-hello.mjs) | boot, mount a file, run it with `node` |
| 2 | [`02-files.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/02-files.mjs) | `container.fs`: write, read, list, remove |
| 3 | [`03-npm-install.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/03-npm-install.mjs) | `npm install` from the registry, then `require` it |
| 4 | [`04-shell.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/04-shell.mjs) | shell lines: pipes, `&&`, variables, globs, `grep` |
| 5 | [`05-stdin.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/05-stdin.mjs) | writing to a process's stdin |
| 6 | [`06-watch.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/06-watch.mjs) | `fs.watch` |
| 7 | [`07-server.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/07-server.mjs) | an HTTP server in the container, called from your process |
| 8 | [`08-export.mjs`](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/examples/08-export.mjs) | exporting the filesystem |

Run one directly with `node node_modules/@dyspel/webcontainer/examples/02-files.mjs`. A script piped into the command runs inside the container, like `bash < script.sh`:

```bash
printf 'echo "home is $HOME"\nnode -e "console.log(6 * 7)"\n' | npx webcontainer
```

The documentation ships in the package too, in `node_modules/@dyspel/webcontainer/docs/`: the API reference, the capability matrix, isolation, migrating from `@webcontainer/api`, and Node.js.

## Quick start

The same code runs in a browser page and in Node.js. To try it in Node, save it as `index.mjs` and run `node index.mjs`.

<!-- smoke: node expect "Hello from WebContainer!" -->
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

In a browser, the page also needs two response headers and the service worker: see [Using it in a web app](#using-it-in-a-web-app).

## Examples

The release checks run every example in this section with plain `node`, against the package as published.

### Files

`container.fs` is a promise-based subset of `node:fs/promises`. Relative paths start at `container.workdir`.

<!-- smoke: node expect "Hello, files!" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();

await container.fs.mkdir('src/utils', { recursive: true });
await container.fs.writeFile('src/utils/greet.js', 'module.exports = (name) => `Hello, ${name}!`;');
await container.fs.writeFile('src/main.js', 'console.log(require("./utils/greet")("files"));');

const entries = await container.fs.readdir('src', { withFileTypes: true });
console.log(entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)));   // [ 'utils/', 'main.js' ]

const proc = await container.spawn('node', ['src/main.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
await proc.exit;
```

### Install packages from npm

<!-- smoke: node expect "172800000" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.mount({
  'package.json': { file: { contents: JSON.stringify({ name: 'demo', dependencies: { ms: '^2.1.3' } }) } },
});

const install = await container.spawn('npm', ['install']);
install.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
if ((await install.exit) !== 0) throw new Error('npm install failed');

const run = await container.spawn('node', ['-e', 'console.log(require("ms")("2 days"))']);
run.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
await run.exit;
```

### Shell commands

`jsh` is the container's shell. `spawn('jsh', ['-c', line])` runs one line; `spawn('jsh')` with no arguments is an interactive session for a terminal.

<!-- smoke: node expect "2 pear" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('fruit.txt', 'pear\napple\npear\nfig\n');

const proc = await container.spawn('jsh', ['-c', 'cat fruit.txt | sort | uniq -c']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));
await proc.exit;
//       1 apple
//       1 fig
//       2 pear
```

### Write to a process's stdin

<!-- smoke: node expect "you typed: hello" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('ask.js', `
  process.stdin.once('data', (data) => {
    console.log('you typed: ' + String(data).trim());
    process.exit(0);
  });
`);

const proc = await container.spawn('node', ['ask.js']);
proc.output.pipeTo(new WritableStream({ write: (text) => console.log(text.trimEnd()) }));

const input = proc.input.getWriter();
await input.write('hello\n');
await proc.exit;
```

### Watch files

<!-- smoke: node expect "change notes.txt" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.fs.writeFile('notes.txt', 'v1');

const watcher = container.fs.watch('notes.txt', (event, filename) => console.log(event, filename));
await container.fs.writeFile('notes.txt', 'v2');   // → change notes.txt

await new Promise((resolve) => setTimeout(resolve, 200));
watcher.close();
await container.teardown();
```

### Run a server and call it

A server listening inside the container fires `server-ready`. In a browser its URL is a preview URL you can put in an `<iframe>` ([below](#preview-a-server-in-an-iframe)). In Node.js, `startNodePreviewServer()` gives it a real port:

<!-- smoke: node expect "hello from /api" -->
```js
import { WebContainer } from '@dyspel/webcontainer';
import { startNodePreviewServer } from '@dyspel/webcontainer/node';

const container = await WebContainer.boot();
await container.mount({
  'server.js': {
    file: { contents: 'require("http").createServer((req, res) => res.end("hello from " + req.url)).listen(3000)' },
  },
});

// Port 0: let the OS pick a free host port for each container port.
const preview = startNodePreviewServer(container, { mapPort: () => 0 });
const ready = new Promise((resolve) => container.on('server-ready', (port) => resolve(port)));

const server = await container.spawn('node', ['server.js']);
const port = await ready;
await new Promise((resolve) => setTimeout(resolve, 100));   // the host listener binds right after

const { url } = preview.listeners.get(port);
console.log(await (await fetch(new URL('/api', url))).text());   // hello from /api

server.kill();
await preview.close();
await container.teardown();
```

### Export the filesystem

<!-- smoke: node expect "a.txt: A" -->
```js
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();
await container.mount({ src: { directory: { 'a.txt': { file: { contents: 'A' } } } } });

// The same tree format mount() takes; 'binary' and 'zip' are the other formats.
const tree = await container.export('src', { format: 'json' });
for (const [name, node] of Object.entries(tree)) console.log(`${name}: ${node.file.contents}`);   // a.txt: A
```

### In a browser

These need a page, so the release checks cover them through the [example apps](#example-apps) instead.

#### Preview a server in an iframe

```js
container.on('server-ready', (port, url) => {
  document.querySelector('iframe').src = url;
});
await container.spawn('npm', ['run', 'dev']);
```

#### A terminal with xterm.js

```js
import { WebContainer, attachTerminal } from '@dyspel/webcontainer';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

const terminal = new Terminal({ convertEol: true });
terminal.open(document.getElementById('terminal'));

const container = await WebContainer.boot();
const shell = await container.spawn('jsh', { terminal: { cols: terminal.cols, rows: terminal.rows } });
attachTerminal(terminal, shell);   // keyboard in, output out, resizes followed
```

#### Keep the filesystem across reloads

```js
const persistence = container.getPersistence({ backend: 'indexeddb', name: 'my-project' });
await persistence.restoreSnapshot();   // false the first time
// … later, e.g. after each save:
await persistence.saveSnapshot();
```

## Example apps

Each is a small Vite app in the repository's [`examples/`](https://github.com/Dyspel/webcontainer/tree/main/examples) directory. Run one with `npm install && npm run dev` in its directory.

| | |
|---|---|
| **[Terminal](https://github.com/Dyspel/webcontainer/tree/main/examples/terminal)**<br>An interactive shell in xterm.js: try `ls`, `node`, `npm install`.<br><br>![A shell in the browser running commands in the container](https://raw.githubusercontent.com/Dyspel/webcontainer/main/examples/terminal/screenshot.png) | **[Playground](https://github.com/Dyspel/webcontainer/tree/main/examples/basic-playground)**<br>Edit `index.js`, run it, and see its HTTP server in a preview.<br><br>![An editor, a terminal and a live preview](https://raw.githubusercontent.com/Dyspel/webcontainer/main/examples/basic-playground/screenshot.png) |
| **[IDE](https://github.com/Dyspel/webcontainer/tree/main/examples/full-ide)**<br>A file tree, a tabbed editor and several terminals.<br><br>![A file tree, an editor and a terminal running npm start](https://raw.githubusercontent.com/Dyspel/webcontainer/main/examples/full-ide/screenshot.png) | **[Server-resident](https://github.com/Dyspel/webcontainer/tree/main/examples/server-resident-container)**<br>The container runs in Node.js; a thin browser tab drives it over a WebSocket. |

## Using it in a web app

`boot()` is sandboxed by default: the container runs in an opaque-origin iframe with no access to your page's cookies, storage or DOM. `boot({ isolation: 'same-realm' })` runs guest code in your page's own realm instead; use it only for code you trust. See [isolation](https://github.com/Dyspel/webcontainer/blob/main/docs/isolation.md).

Your app has to serve three things.

**1. Cross-origin isolation headers** on the page that boots the container:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

**2. The service worker, from the root of your site.** It answers preview URLs (`/_container/<port>/…`) for servers running in the container. Copy it into your static directory and say where it is before you boot:

```bash
cp node_modules/@dyspel/webcontainer/dist/sw/service-worker.js public/service-worker.js
```

```js
globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';
```

Without it the container still boots and runs `node` and `npm`; only preview URLs are unavailable, and the container emits an `error` event saying so.

**3. esbuild-wasm**, which the container uses for TypeScript and JSX and which in-container bundlers call. A dev server that serves `node_modules` (Vite's does) needs nothing. For a production build, copy the two files and point at them:

```bash
mkdir -p public/esbuild-wasm
cp node_modules/esbuild-wasm/esm/browser.js node_modules/esbuild-wasm/esbuild.wasm public/esbuild-wasm/
```

```js
if (import.meta.env.PROD) {
  globalThis.__wc_esbuild_wasm_urls = {
    esmUrl: '/esbuild-wasm/browser.js',
    wasmUrl: '/esbuild-wasm/esbuild.wasm',
  };
}
```

Copy them from the `esbuild-wasm` this package installed: the two files must be the version it depends on.

### Vite

The headers are the only setting the package needs:

```js
// vite.config.js
const headers = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
export default {
  server: { headers },
  preview: { headers },
  build: { target: 'es2022' },   // only for top-level await, as in the samples above
};
```

The samples here use top-level `await`; before Vite 7, `vite build`'s default target rejects it.

Do not add the package to `optimizeDeps.exclude`: its CommonJS dependencies then reach the browser unconverted and the page fails to load. It has been tested with Vite 5.

## Node.js

`import { WebContainer } from '@dyspel/webcontainer'` works in Node.js as it is: `boot()` loads the kernel from the installed package. There is no sandbox in Node. Guest code runs in your process, with its own `process`, `console` and `Buffer`, so it cannot replace yours; run code you do not trust in a separate process or a browser.

`@dyspel/webcontainer/node` adds what only a server can do:

| | |
|---|---|
| `startNodePreviewServer(container, options)` | a real `http.Server` on the host for each port a container server listens on |
| `startNodeRpcServer(options)` | serve containers over a WebSocket, for a browser to drive with `@dyspel/webcontainer/remote-client` |
| `bootNode(options)` | `WebContainer.boot()` with a kernel binary of your choice (`wasmPath`) |

More in [NODE.md](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/NODE.md).

## API at a glance

```ts
const container = await WebContainer.boot({ workdirName?, isolation?, coep?, forwardPreviewErrors?, previewUrlFormat? });

container.workdir                                   // '/home/project'
await container.mount(tree, { mountPoint? })        // a FileSystemTree, or a binary snapshot
await container.export(path, { format? })           // 'json' | 'binary' | 'zip'
const proc = await container.spawn(cmd, args?, { cwd?, env?, terminal?, output?, timeout?, signal? })
container.on('server-ready' | 'port' | 'preview-message' | 'error' | 'xdg-open' | 'code', listener)
await container.teardown()

container.fs.readFile(path, encoding?)               container.fs.writeFile(path, data, options?)
container.fs.readdir(path, { withFileTypes? })       container.fs.mkdir(path, { recursive? })
container.fs.rm(path, { recursive?, force? })        container.fs.rename(from, to)
container.fs.watch(path, options?, listener)

proc.output     // ReadableStream<string>: stdout and stderr together
proc.input      // WritableStream<string>
proc.exit       // Promise<number>
proc.kill()     proc.resize({ cols, rows })
```

The full reference, with what each option does, is [API.md](https://github.com/Dyspel/webcontainer/blob/main/docs/API.md).

| Import | For |
| --- | --- |
| `@dyspel/webcontainer` | `WebContainer`, `attachTerminal`, `PersistenceManager`, `precompileKernel` |
| `@dyspel/webcontainer/node` | `startNodePreviewServer`, `startNodeRpcServer`, `bootNode` |
| `@dyspel/webcontainer/remote-client` | a browser client for a container that lives on a server |
| `@dyspel/webcontainer/persistence` | saving and restoring the filesystem |
| `@dyspel/webcontainer/utils` | `reloadPreview`, as in `@webcontainer/api/utils` |
| `@dyspel/webcontainer/connect` | `setupConnect`, as in `@webcontainer/api/connect` |
| `@dyspel/webcontainer/shared-worker-entry` | one container shared by every tab of an origin |

## What does not work yet

- **Shell**: the built-in commands are `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `head`, `tail`, `grep` (regular expressions; `-i -v -c -n -l -q -w -F`), `wc`, `sort`, `uniq`, `cut`, `tr`, `basename`, `dirname`, `seq`, `echo`, `env`, `which`, `test` and `cd`, plus `node`, `npm`, `npx` and `git`. There is no `sed`, `awk`, `find` or `xargs`, and no `for` or `while` loops.
- **Native addons** (`.node` files) do not load; packages with a WebAssembly build (napi-rs `wasm32-wasi`) use that instead.
- The details, per framework and per API, are in the [capability matrix](https://github.com/Dyspel/webcontainer/blob/main/docs/CAPABILITY-MATRIX.md); the differences from `@webcontainer/api` are in the [migration guide](https://github.com/Dyspel/webcontainer/blob/main/docs/MIGRATION.md).

## Documentation

Also in the package, under `docs/`.

- [API reference](https://github.com/Dyspel/webcontainer/blob/main/docs/API.md)
- [Capability matrix](https://github.com/Dyspel/webcontainer/blob/main/docs/CAPABILITY-MATRIX.md)
- [Isolation and the security model](https://github.com/Dyspel/webcontainer/blob/main/docs/isolation.md)
- [Migrating from `@webcontainer/api`](https://github.com/Dyspel/webcontainer/blob/main/docs/MIGRATION.md)
- [Node.js](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/NODE.md)
- [Changelog](https://github.com/Dyspel/webcontainer/blob/main/CHANGELOG.md)

Bug reports and pull requests are welcome on [GitHub](https://github.com/Dyspel/webcontainer/issues). If this saves you time, the [repository README](https://github.com/Dyspel/webcontainer#support-the-project) lists ways to support its development.

## License

MIT
