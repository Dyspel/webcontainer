# Changelog

Versions of `@dyspel/webcontainer`, the npm package in `packages/webcontainer`.
Prereleases are published under the `next` dist-tag.

## Unreleased

### Added

- **An agent can observe the running app: `fetchPreview`, `previewLogs`,
  `previewDom`, `screenshotPreview`.** Checking a dev server's page took a
  browser driven from outside. `fetchPreview(port, path, init)` requests a
  route through the container's network bridge, no iframe or Service Worker,
  on Node too, and answers `{ status, headers, body, durationMs }` with the
  body as text or base64. With observation on (`observePreviews: true`, or
  the first call), preview HTML gets a script that reports the page's
  console, uncaught errors, unhandled rejections and network requests;
  `previewLogs(port, { since })` reads them from bounded per-port buffers
  and `on('preview-log')` streams them. `openPreview` loads a route in a
  hidden page; `previewDom` returns its DOM after scripts ran (or a
  selector's elements, or text) and `screenshotPreview` a PNG, drawn in the
  browser from the DOM and computed styles through an SVG foreignObject
  (approximate, with notes on what it misses). On Node, the optional
  `playwright` package gives real Chromium pages and screenshots; without
  it those calls reject with `ERR_PREVIEW_UNAVAILABLE`. Every result is
  JSON; errors carry a `code`. Same API under the sandboxed and the
  same-realm boot (`docs/API.md`, "Observing previews").
- **Tools for models, out of the box: `createContainerTools`, provider
  adapters and an MCP server.** Driving a container from a model took glue
  code for every tool. `createContainerTools(container)` returns tool
  definitions (JSON Schemas, descriptions written for the model) and a
  `call(name, args)` that validates the arguments and answers with text and
  image content: `exec`, `read_file` (line ranges, images as images, binary
  detection), `write_file`, `apply_patch` (git-style unified diffs or `***
  Begin Patch` blocks; several files, new, deleted and renamed files, fuzz
  and whitespace-tolerant placement, all or nothing with a per-hunk error
  naming the closest match), `list_files`, `search`, the preview tools,
  the checkpoint tools, `fork` (other tools take its id as `container`) and
  `stop_process` for servers started with `waitForPort`. Failures come back
  as results with a code and a hint; long output is cut with a marker.
  `toAnthropicTools` / `runAnthropicToolUses` and `toOpenAITools` /
  `callOpenAITool` convert to and from the provider formats without their
  SDKs. `@dyspel/webcontainer/mcp` serves the same tools over the Model
  Context Protocol (2026-07-28 and the initialize-based revisions back to
  2024-11-05) on any transport, and the `webcontainer-mcp` command is a
  stdio server on Node that loads a project directory (`--dir`) and can
  write changes back (`--persist`) (`docs/API.md`, "Tools for models").

### Fixed

- **No 404s in the page's console when a Vite dev server serves the
  package.** Vite runs pre-bundled dependencies from `node_modules/.vite/deps/`,
  where the package's module-relative URLs point at `node_modules/wasm/` and
  `node_modules/node_modules/`. Each boot tried both before the right URL, and
  each miss was a red "Failed to load resource" error. Found by a fresh Vite
  app that installed 0.1.0-rc.8 from npm.
- **`require.extensions` works as in Node, so loader hooks run.** It was
  missing from `require`, and `Module._extensions` held no-op functions the
  loader never called. Next 15.5's `next dev` read
  `require.extensions['.js']` at startup and died with "Cannot read
  properties of undefined (reading '.js')". The table is now one object
  (`require.extensions === Module._extensions`), holding `.js`, `.json`
  and `.node` as in Node 24, and a replaced or added entry loads the files it
  matches: pirates, @babel/register, ts-node, esbuild-register and Vite's
  CommonJS config loader all work this way. `module._compile(code,
  filename)` runs the code; before, it did nothing. TypeScript, JSX and
  `.mjs` files that no hook claims still load the runtime's own way. 9
  cases compared with real Node (`tests/require-extensions-like-node.test.ts`).
- **`npm run <script> <args>` passes the arguments to the script.**
  `npm run dev -- --port 5175` ran `vite` without `--port 5175`, and
  `npm start`/`npm test` dropped theirs too. An npm option before the script
  name (`npm run --silent build`) was taken for the script's name. As in npm
  10, positional arguments and everything after `--` are appended to the
  script, each quoted for the shell, and the `>` banner shows the command
  that runs. Checked against npm 10 (`tests/npm-exec.test.ts`).
- **`execSync('npm config get registry')` answers as npm does.** Next 15.5
  asks for the registry this way before it downloads its compiler, and
  `execSync` threw for every `npm` command. `npm config get <key>` (several
  keys print `key=value` lines), `npm get`, `npm -v`, `npm root` and
  `npm prefix` now answer synchronously with npm 10's defaults, and
  `npm_config_<key>` environment variables override them, as in npm. Other
  `npm` commands still need `spawn` or `exec`.
- **Installing `next` installs its wasm compiler with it.** A project with
  `next` now also gets `@next/swc-wasm-nodejs` of the same version, the way
  `rollup` gets `@rollup/wasm-node`. Without it the first `next dev`
  downloaded the wasm compiler, then both native Linux builds (652 MB
  written in a fresh app), and did not start. `package-lock.json` still
  leaves it out, as npm's would. A Next version with no wasm build of the same
  number (15.5.9 has none) installs as before.
- **`AsyncLocalStorage.snapshot()` and `AsyncLocalStorage.bind()`.** Next 15
  calls `snapshot()` for every request, and a fresh app's page was a 500:
  "maybeGlobalAsyncLocalStorage.snapshot is not a function". Both statics
  now exist, as in Node 18.16+, and subclasses inherit them. 10 cases
  compared with real Node (`tests/async-local-storage-like-node.test.ts`).
- **The `AsyncLocalStorage` store crosses `queueMicrotask`, stream events and
  `MessagePort` messages, as in Node.** A `queueMicrotask` callback and a
  stream's `'data'` and `'end'` events ran with no store: the realm's own
  `queueMicrotask`, and the ticks inside `stream`, did not carry it. A
  `MessagePort`'s listeners ran in whatever store was current when the
  message arrived; Node runs them in the store current when the channel was
  created. React and Next.js schedule server rendering work through these.
  14 async boundaries and 3 port cases compared with real Node.
- **No `[wc-render]` or `[wc-fs-stat-throw]` lines in a Next.js app's
  terminal.** These diagnostics switched on whenever
  `globalThis.__wc_trace_log` existed, and the runtime's own Next.js patches
  create it as they run. A fresh `next dev` printed a line for every module it
  loaded and two for every missing file into the user's output, and captured a
  stack trace for each. Only `WC_DEBUG_RENDER=1` or
  `globalThis.__wc_debug_render = true` turn them on now.
- **`next dev` serves pages: the `AsyncLocalStorage` store survives `await`
  in code that a direct `eval` runs from a string literal.** In dev, Next.js
  has webpack put every module of its server bundles in `eval("…")`, where
  no `await` was instrumented. Next lost its request store after the first
  one, and every page of a fresh Next 15.5 app was a 500: "Invariant:
  Expected workUnitAsyncStorage to have a store". The code inside
  `eval("…")`, and inside `eval(f("…"))` for webpack's Trusted Types form,
  is now instrumented like code loaded from a file. A fresh Next 15.5 app now
  serves its page, and hot reload takes about half a second. 4 cases compared
  with real Node.
- **Stack traces give a CommonJS file's own line numbers.** The module
  wrapper put a newline after its header and another after its `process`
  binding, so every frame of an error pointed two lines below the real one, and
  `container.exec()`'s parsed errors were two lines off. The header now shares
  the file's first line, as Node's does. A frame on line 1 still reports its
  column plus the header's length: Node compiles its wrapper without source
  text, which a browser cannot. Compared with real Node
  (`tests/stack-lines-like-node.test.ts`).
- **A CommonJS module that starts with `'use strict'` runs in strict mode.**
  The runtime's `var process = …` line came before the module's code, so the
  directive was an ordinary expression and the module ran sloppy: assigning
  an undeclared name did not throw, and `this` in a plain function call was
  the global object. `process` is now a parameter of the module wrapper, so
  the directive is the first statement, as in Node.
- **Preview URLs on a Node boot are `http://localhost:<port>`, not
  `null/_container/<port>/`.** `server-ready` and `port` events built the
  URL from `globalThis.location`, which on Node is the runtime's own stub for
  guest code, with the opaque origin `'null'`. An opaque origin now counts as
  no location, as `previewUrl()` already assumed.
- **Hot updates reach an open preview.** A WebSocket a preview page opened
  reached the container's server without the handshake headers a browser
  sends: no subprotocol, no `Sec-WebSocket-Key` and no version. Vite takes
  only `vite-hmr` sockets and its bundled `ws` answers a bad key with a 400,
  so the preview's HMR client stayed at `[vite] connecting...` and an edit
  showed only after a reload. The subprotocols the page offered are now
  forwarded, missing handshake headers are filled in, and the runtime's own
  `ws` client no longer sends a 19-byte key. The server also sees
  `host: localhost:<port>`, as on preview HTTP requests, so Vite's
  `allowedHosts` check passes on a deployed origin. In a browser, 106 edits
  in a row each showed in the open preview (median 57 ms); before, none did.
- **`require('ws')` is the WebSocket class, as in the ws package.** When a
  project used `ws` without installing it, the runtime's own copy was a
  plain object, so `const WebSocket = require('ws'); new WebSocket(url)`
  threw "is not a constructor". `WebSocket`, `WebSocketServer` and `Server`
  are still properties of it.
- **Next.js hot updates reach an open preview.** In Node an upgrade
  request's `req.socket` is the socket the `upgrade` handler gets; here it
  was a stub with only an address. Next's dev server hands `req.socket` to
  its bundled `ws`, which threw `t.on is not a function`, so the preview's
  HMR socket never connected and edits showed only after a reload.
- **A `ws` client reaches a server in its own container on a Node host.**
  The runtime's `ws` client looked servers up on the realm's default network
  bridge rather than its container's, so on a Node host running containers
  it found no upgrade handler for a server it could reach over HTTP.
- **WebSocket messages between processes arrive later, as in Node, and a
  client's socket closes when its process exits.** A message one process sent
  ran the other's handlers inside `send()`, on the sender's stack. A client
  calling `process.exit()` in its `message` handler threw `ProcessExitError`
  into Vite's ws `Sender`, and its socket stayed open after it exited, so
  the error came again on every later broadcast. Both directions now deliver
  on a microtask, in order, and an exiting process closes its client
  sockets, so the server sees `close`.
- **A container can start any number of `node` and `npm` processes.** The
  kernel kept every process in its table after it ended and counted it
  against the limit of 64 live processes, so the 65th `node`, `npm`, `npx`,
  `pnpm` or `yarn` a container ever started got `EAGAIN`, and `exec()` of it
  never settled. A dev session or an agent running commands reached that
  within minutes. Ended and killed processes now leave the table, so the
  limit counts only live ones (`tests/process-table-reaped.test.ts` runs 120
  in a row; it failed at the 65th before).
- **A process that has exited is freed.** Every `node` process's `fs` module
  joined a realm-wide watcher bridge and stayed in it after the process
  ended, so its whole runtime (process object, streams, module cache) stayed
  reachable: about 200 KB per process, for the life of the page or Node
  host. An agent running a few thousand commands held hundreds of MB. The
  bridge now refers to each subscriber weakly, so a module still in use (a
  forked dev server keeps using its launcher's watchers) keeps receiving
  events, and one nothing uses is collected. Measured at 2 KB per process
  after GC.
- **`fs.watch` sees only its own container's writes.** The watcher bridge
  is shared by every container in a page or Node host, so with several
  containers running, a watcher in one fired on every write in all the
  others: ten agent containers meant every dev server rebuilt on every
  container's edits. Watch events now carry the container they came from,
  and subscribers skip other containers' events.
- **A dev server's WebSocket closes cleanly when the preview goes away.**
  When the browser side of a socket closed, `ws` (bundled by Vite and
  others) threw `Cannot read properties of undefined (reading
  'endEmitted')`: its close handler reads the socket's stream state, as on
  a Node socket, and ours had none. The server never marked the client
  closed. The socket now has that state.

### Added

- **`container.exec()`: a command's result as data.** An agent driving a
  container read the merged terminal output and had to guess what happened.
  `exec(command, args?, options?)` resolves with the exit code (or
  `signal: 'SIGTERM'` and `timedOut` when killed), stdout and stderr apart,
  the duration, the files created, modified and deleted (workdir-relative,
  `node_modules` skipped unless asked), the ports opened, and the errors
  already parsed from the output: Node stack traces, `tsc` (both forms),
  esbuild, Vite and npm, each with file, 1-based line and column. All of it
  is plain JSON, for a tool schema. Without `args` the command is a shell
  line, as Node's `child_process.exec`. `waitForPort` returns once a dev
  server listens and leaves it running behind a handle. Works the same in
  the isolated sandbox, where it runs inside the guest. The parser is
  exported as `parseErrors(text)`. `spawn()` is unchanged.
- **Checkpoints and forks: `snapshot()`, `restore()`, `diff()` and
  `fork()`.** An agent can save the whole filesystem, installed
  `node_modules` included, try something, and roll back, or fork the
  container to try several fixes side by side. The kernel's filesystem is
  now copy-on-write: a snapshot or fork shares every inode and every file's
  bytes with the live tree, so it takes O(1) time and memory and later
  writes copy only what they touch. On a vite + react + typescript install
  (3,493 files, 54 MB) a snapshot takes 0.26 ms, a fork 0.12 ms, restoring
  all of `node_modules` after `rm -rf` 10 ms, and 50 snapshots plus 10 forks
  grew WASM memory by nothing, where one full export takes 440 ms and
  166 MB. `restore()` works while processes run: they see the restored tree
  and `fs.watch` listeners, a dev server's included, hear about every
  changed path. `listSnapshots()` and `deleteSnapshot()` manage them, and
  results are plain JSON. Both isolation modes; an isolated fork runs in the
  same sandbox. A fork copies no processes and, in a browser, has no preview
  URLs. See docs/API.md.
- **`npm create`, `npm exec` and `npx` for packages the project does not
  have.** `npm create vite@latest my-app -- --template react-ts`, the way
  Vite's docs start a project, was "unknown command", and npx ran only
  binaries already in `node_modules/.bin`. As in npm, a missing package is
  installed into a cache directory outside the project (`/tmp/npx/`) and its
  binary runs in the current directory. `npm init <initializer>`,
  `npm x`, `npx -p`, `npx --no`, `pnpm create` and `yarn create` work too.

## 0.1.0-rc.8 — 2026-12-19

`nuxt dev` serves its pages, vite 8 runs with no setting and keeps serving
under parallel requests, and `npm install` writes what real npm writes. The
built-in modules were compared with real Node, one program run in both:
`stream` is now Node's own code, and `http`, `fs`, `events`, `zlib`, `net`,
`process` and `child_process` give Node's results in every compared case.
The shell keeps stderr apart from stdout.

### Fixed

- **Loading a built-in into the QuickJS engine no longer calls its
  functions.** To tell classes from functions it called each one with no
  arguments, so `http.request()` made a GET to port 80, and a refused
  connection was an uncaught exception. Classes are now told by their source.
- **`npm install` keeps package-lock.json when the tree contains an npm
  alias.** An alias such as `"wrap-ansi-cjs": "npm:wrap-ansi@^7.0.0"`
  (used by `@isaacs/cliui`, so present wherever `glob` is) was pinned under
  the alias name instead of the real package. The real package's pins then
  lacked the aliased version, the lock looked stale, and npm resolved the
  whole tree from package.json again: in the nuxt fixture, adding one package
  moved nuxt 3.21.6 → 3.21.11, vite 7.3.3 → 7.3.8 and rollup 4.60.4 →
  4.71.1. When the lock really is stale, npm's output now says which
  dependency it could not satisfy.
- **`http.request()` emits `socket`.** Node gives every client request a
  socket on the next tick and emits `socket`; ours never did. httpxy, which
  nitro uses to proxy each nuxt dev request to its dev worker, sends the
  request body only from that event, so the proxied request was never sent
  and nuxt dev pages got no answer. `req.socket` is now set too.
- **A server sees request header names in lowercase**, as in Node, and
  `req.rawHeaders` is set. A request from another in-container client kept
  the client's spelling, so a proxied `X-Forwarded-For` could not be read
  as `req.headers['x-forwarded-for']`.
- **`appendHeader()` on client requests and server responses** (Node
  18.3+). nitro's dev proxy adds `x-forwarded-for` with it on every request
  it forwards, and the missing method threw before the request was sent.
- **`destroy()` on incoming messages** (a client's response, a server's
  request). httpxy destroys each response it has relayed, so every nuxt dev
  request ended in an uncaught "proxyRes.destroy is not a function".
- **`nuxt dev` renders its pages**, with the fixes above: `GET /` on the
  nuxt fixture returns its own page, same-realm and under the default
  isolated boot, and an edit shows in the next render (5/5 runs of each
  row). The nuxt rows now require the fixture's page, not just a 200 that a
  loading page could give.
- **vite 8 keeps serving when rolldown's locks are contended.** rolldown's
  wasm shares memory with pool threads, and a browser refuses to block the
  page's main thread, so a lock held by a pool thread trapped there with
  "Atomics.wait cannot be called in this context". Every later request then
  failed too. Requests made one at a time hit it about once in 48 runs;
  parallel ones, as a page load makes, hit it within 16 edits in 6 of 6
  browsers. Threaded wasm on the main thread now polls for the lock, and
  answers the pool threads' file calls while it does. After 30 seconds it
  gives up with an error rather than freeze the page. 0.1.0-rc.6 and rc.7
  are affected.
- **`MessagePort.ref()` keeps the process alive**, as in Node, for the global
  `MessageChannel` and the one in `worker_threads`. Wasm addons built with
  napi-rs rely on it while their threads work. Without it `vite` 8 could be
  ended as idle, with code 0, before its server was listening: on a loaded
  machine the "ready" banner never came, although the port answered.
- **`npm install` puts the project's own dependencies at the top level.** A
  package's dependency could take the slot first: with `ms@^2` in
  package.json and a package that wants `ms@^1`, the project's
  `require('ms')` got 1.0.0 and 2.x landed where nothing finds it. A copy
  that is already there and in range is now shared instead of installed
  twice, and a nested copy no longer hides the version a neighbour needs.
- **`npm install` installs the project's `optionalDependencies`**, unless
  they need another platform or do not exist. They were ignored.
- **`npm install` installs peer dependencies**, the project's and its
  packages', as npm does since version 7.
- **`npm install` fails at once for a package that does not exist**, instead
  of asking the registry for it 200 times, and looks an `npm:` alias up
  under the real package's name.
- **`npm install` saves what real npm saves.** package-lock.json is written,
  with the native platform packages npm lists on every system, so the
  project installs correctly outside the container too. `-D`, `-O`, `-E`,
  `--save-peer`, `--no-save` and `--no-package-lock` work; they were ignored,
  and every package went to `dependencies`. A bare name is saved as
  `^2.1.3` rather than `*`, package.json keeps its indentation, and a failed
  install no longer changes it. `npm ci` needs a lockfile and starts from an
  empty `node_modules`; `npm update` moves packages within their range.
  `tests/npm-save.test.ts` compares 35 cases with real npm. pnpm and yarn
  neither read nor write package-lock.json.
- **`npm prune` keeps indirect dependencies.** It removed everything not
  listed in package.json. `npm uninstall` now also removes what only the
  uninstalled package needed.
- **vite 8 starts from a `node_modules` installed on Linux.** With rolldown's
  native binding there, `require` returned a stand-in parser, so rolldown
  never tried its wasm build and failed while loading. The native one is now
  reported missing when the wasm one is installed.
- **vite 8 needs no setting.** Workers of wasm addons (napi-rs, emnapi) get
  real threads by default when the page is cross-origin isolated; they cannot
  work without. Other file-mode workers stay cooperative, since a real thread
  cannot listen on a port or start child processes yet.
  `WC_REAL_FILE_WORKERS=1` gives every worker a real thread and `=0` none.
- **RSA encryption**: `crypto.publicEncrypt`, `privateDecrypt`,
  `privateEncrypt` and `publicDecrypt`, with OAEP (any hash, with or without
  a label), PKCS#1 v1.5 or no padding. `mysql2` needs `publicEncrypt` to log
  in to MySQL 8 without TLS. `tests/crypto-rsa-encryption.test.ts` has real
  Node decrypt what the runtime encrypts, and the reverse.
- **`instanceof Stream` is true for every stream.** It was true only for
  readable ones; a `Writable` or an HTTP message failed the test.
- **`http.ServerResponse` behaves as in Node.** `end()` and `write()` call
  their callbacks and honour the encoding, each `Set-Cookie` value stays a
  header of its own, `getHeader()` returns the value that was set,
  `writeHead()` accepts an array, and header methods throw once the headers
  are sent. A body without `writeHead()` now calls it, which is what
  `on-headers` hooks into (express-session, compression). Also new:
  `http.OutgoingMessage`, `setHeaders()`, `getRawHeaderNames()`, `res.req`,
  and the standard status text. `tests/http-server-response.test.ts` runs
  36 cases here and in real Node.
- **`setEncoding()` on HTTP messages works.** `'data'` kept giving Buffers,
  so a character split over two chunks of a streamed response was corrupted.
- **`Buffer.toString()` and `StringDecoder` keep a byte order mark**, as in
  Node.
- **`http.request()` behaves as in Node.** `write()` and `end()` take
  encodings and callbacks; `'finish'`, `'close'` and `'timeout'` are emitted;
  `setTimeout()`, `timeout`, `signal` and `auth` work; `destroy()` and
  `abort()` stop the request with `ECONNRESET`; a `URL` object keeps its
  path; header lookups ignore case; a refused connection has the code
  `ECONNREFUSED`; and a request without a `'response'` listener no longer
  keeps the process from exiting. `tests/http-client-request.test.ts` runs 33
  cases here and in real Node.
- **`fs.appendFile()` no longer damages binary files.** All three forms read
  the file as text and wrote it back, so every byte that is not UTF-8 was
  lost.
- **`fs.writeFile()` honours its options**: the encoding
  (`writeFileSync(file, data, 'base64')` wrote the base64 text), the `a`,
  `ax` and `wx` flags, a file descriptor or `FileHandle` as the target, and
  iterables and streams as data. `createWriteStream()` honours encodings too.
- **`for await` over a stream sees every chunk.** Chunks that arrived while
  the loop body ran were lost: `for await (const c of Readable.from(['a',
  'b']))` gave only `a`. An error now ends the loop instead of hanging it,
  and leaving the loop destroys the stream.
- **`https.request({ hostname })` uses https.** `https` was the `http`
  module, so options without a protocol went to `http://hostname:80`.
- **`createServer(options, handler)` uses the handler**, for `http` and
  `https`. The options were taken for it, so requests failed.
- **`stream` is Node's own implementation**, generated from the
  `readable-stream` package (`npm run build:stream`), in place of a
  simplified one. New with it: backpressure, object mode, paused reading and
  `'readable'`, `setEncoding()`, `unpipe()`, `cork()`, `construct`, the
  iterator helpers (`map`, `filter`, `toArray`, …), `stream.compose()`, and
  `fromWeb()` / `toWeb()`. `fs.createReadStream()` and `createWriteStream()`
  use file descriptors, so `start`, `end`, `flags`, `fd` and `autoClose`
  work. `StringDecoder` supports every encoding; `hex` and `base64` threw.
- **`events` behaves as in Node**: `captureRejections`, symbol event names in
  `eventNames()`, `signal` in `events.once()` and `events.on()`, the `close`
  option of `events.on()` (which ended on `'end'` and `'close'` uninvited),
  and Node's error codes. `listeners()` returns the functions given to
  `once()`, not their wrappers, and names without listeners are dropped.
- **`zlib` streams data as it arrives**, instead of holding all of it until
  the end. `flush()`, `params()`, `reset()`, `close()` and `bytesWritten`
  work; so do the options (`level`, `dictionary`, `windowBits`,
  `maxOutputLength`, `finishFlush`, `info`, …), which were ignored. Gzip files
  with several members are read whole (only the first was returned), errors
  carry Node's `code` and `errno`, and `stream._handle` is a working codec,
  which `ssh2` and `pngjs` drive directly.
- **`net.Socket` is a Duplex stream**, as in Node, so writes have
  backpressure, `pause()`, `setEncoding()`, `for await` and `pipe()` behave as
  they do on any stream, and half-open connections follow `allowHalfOpen`.
  Events come in Node's order; writes made before the connection is up are
  sent once it is; `bytesWritten` counts bytes, not characters;
  `setTimeout()` emits `'timeout'`; refused connections carry `syscall`,
  `address` and `port`; and `server.getConnections()` counts connections
  (it always said 0). A `'connection'` listener added with `on()` to a server
  made without one ran twice per connection.
- **`process` behaves as in Node** in more places. `process.stdout` and
  `process.stderr` are Writable streams: listeners added to them are kept
  (`on()` did nothing), `pipe()` into them works and leaves them open, and
  writes take Buffers in any encoding. `process.emitWarning()` emits
  `'warning'` and prints Node's message, codes included. `process.exitCode`
  rejects what Node rejects, and `process.exit()` with no code uses it.
  `process.memoryUsage()` reports the heap, and `memoryUsage.rss()` exists.
- Streams take any TypedArray or DataView as a chunk, as Node does; only
  Uint8Array was accepted. `pipe()` into `process.stdout` or `stderr` no
  longer ends them.
- `process.exit()` in a parent that has a child process running no longer
  reads the child's state: while the child was loading modules, the parent's
  exit was taken for one inside `require()` and did not end the parent.
- **`child_process` behaves as in Node.** A child's stdin is a Writable
  (bytes in any encoding reach it; `end()` takes a callback), and its stderr
  is a stream of its own, so `exec()` gives stdout and stderr apart (shell
  builtins' stderr is still mixed into stdout). Piped output keeps its
  newlines: it arrived as `\r\n`. A program that does not exist gives
  `'error'` with ENOENT, then `'close'` with -2. `kill()` sets `killed`, and a
  child ended by a signal reports `(null, signal)`; `kill()` returns false
  once the child is gone, and an unknown signal throws ERR_UNKNOWN_SIGNAL.
  `exec()` and `execFile()` honour `timeout`, `killSignal`, `maxBuffer` and
  `encoding`, and their errors carry `code`, `killed`, `signal` and `cmd`,
  with stderr in the message. A SIGTERM handler that calls `process.exit()`
  no longer throws out of the parent's `kill()`.
- **The shell keeps stderr apart from stdout.** `exec()`, `execSync()` and
  `spawnSync()` give a command's error output as stderr, and a failed
  `execSync()` puts it in the error message, as Node does. The shell now
  takes `>&2`, `2>&1`, `N>file`, `N>>file`, `&>file` and `&>>file`, applied
  left to right (`>f 2>&1` sends both to f; `2>&1 >f` only stdout); `>&2` used
  to be a parse error, and `2>/dev/null` dropped stdout as well. A pipe
  carries stdout only. `spawnSync()` of a program that does not exist returns
  Node's shape: `error` with ENOENT, `status: null`, and `output`, `stdout`
  and `stderr` null.
- **`process.nextTick` runs before promise callbacks**, as in Node: after the
  main script, a timer or an immediate returns, its ticks run before the
  promise callbacks it queued (they used to run after). Node's stream code
  uses the same queue, so `'data'` and `'end'` come in Node's order. Still
  different: a tick queued inside a promise callback runs in microtask order,
  where Node waits for every pending promise callback first.
- A killed process's servers are found by what they do, not by their class
  name. In the sandboxed runtime, where a bundler can rename one of two
  classes called `Server`, a killed process's server could keep its port.
- **An http server's request arrives on a `net.Socket`**, as in Node:
  `req.socket`, `req.connection`, `res.socket` and `res.connection` are the
  same socket, with Node's addresses, ports and methods, and the server emits
  `'connection'` with it. `res.socket` is null once the response has finished.
  Destroying the socket before the response is sent closes the request and
  the response, and a client in the container gets ECONNRESET "socket hang
  up"; it used to wait until the 120-second deadline. A server's sockets and
  those of `net.createServer()` pass `instanceof net.Socket`.

## 0.1.0-rc.7 — 2026-12-18

vite 8 builds in a new project: a package.json that lists only `vite`,
installed with `npm install` inside the container. rc.6 needed the
project's `node_modules` to arrive with it. vite 8 still needs
`WC_REAL_FILE_WORKERS=1`.

### Fixed

- **vite 8 from a fresh install builds again.** The current releases (vite 8.4.4,
  rolldown 1.5.1) end the wasm binding's loader with
  `module.exports = __napiModule.exports;`. The runtime rewrites that line
  so a binding loaded asynchronously keeps its exports object, but only
  matched it without the semicolon, so rolldown got an almost empty binding
  and stopped with `Cannot read properties of undefined (reading 'prototype')`.
  The test fixtures pin older releases, which is why every row stayed green.
  The same rewrite also loaded the async instantiate from
  `@napi-rs/wasm-runtime`, which rolldown 1.5's binding no longer depends on
  (it bundles that runtime); it now takes it from the module the binding
  already uses.
- **`npm install` installs the WASI build of napi-rs packages.** Packages
  such as rolldown ship one binding per platform as `optionalDependencies`,
  and the only one a browser can load is the `wasm32` build
  (`@rolldown/binding-wasm32-wasi`). npm in the container ignored optional
  dependencies altogether, so a project that lists only `vite` 8 got no
  binding it could load and stopped with `Cannot find native binding`. An
  optional dependency is now installed when it is a WASI build (named
  `*wasm32*`, declaring `cpu: ["wasm32"]`); native platform bindings are
  still skipped, and an optional dependency that cannot be resolved no
  longer fails the install. Other optional dependencies are still not
  installed.
- **`node:wasi` works in any project.** It used `@tybys/wasm-util` or
  `@napi-rs/wasm-runtime` from the project's own `node_modules` and threw
  "no WASI implementation found" without one. Older napi-rs wasm bindings
  brought one in; newer ones (rolldown 1.5) bundle their runtime and depend
  only on `node:wasi`, so a project with just vite 8 had none. The package
  now ships `@tybys/wasm-util` (MIT) as the fallback; a project's own copy
  is still used first.

### Package

- New dependency: `@tybys/wasm-util` ^0.10.5 (MIT, depends only on
  `tslib`), the implementation behind `node:wasi`.

## 0.1.0-rc.6 — 2026-12-17

vite 8 runs in the browser when the process sets `WC_REAL_FILE_WORKERS=1`:
file-mode worker threads move to real Web Workers. Without the flag nothing
changes for worker threads; see Fixed for the changes every boot gets.

### Added

- **File-mode `worker_threads` on real threads, opt-in.** With
  `WC_REAL_FILE_WORKERS=1` in a process's env, `new Worker('./file.js')`
  runs in its own Web Worker instead of cooperatively on the page's main
  thread. The worker gets its own realm, globals and event loop, so blocking
  with `Atomics.wait` works and a worker's changes to `globalThis` stay its
  own. `require`, `fs` and the built-ins reach the container through blocking
  calls to the parent. Needs a cross-origin-isolated host, as eval-mode
  workers do. Not yet available inside such a worker: `http`/`net` listen and
  `child_process`.
- **vite 8 works** (rolldown's wasm build) when the process runs with
  `WC_REAL_FILE_WORKERS=1`: `vite build`, serving the build, the dev server,
  and HMR under the default isolated boot, measured in Chromium. Without the
  flag rolldown's pool threads still stop at
  `Atomics.wait cannot be called in this context`.

### Fixed

- **napi-rs wasm addons no longer block the page's main thread.** emnapi
  (the runtime under rolldown, oxc and other napi-rs wasm builds) uses
  `Atomics.wait` to lock its threadsafe-function queue unless it believes
  it runs on a browser main thread. It decided that by "this is not Node",
  and a guest is Node by every probe, so on the page's main thread it
  stopped with `Atomics.wait cannot be called in this context`. Seen with
  vite 8.0.13 (rolldown 1.0.1) serving a svelte-ts app. emnapi now asks
  whether the thread can block, so the main thread takes emnapi's own spin
  path and worker threads keep blocking as before.
- **`fs.stat`, `lstat` and `fstat` take `{ bigint: true }`**, in their sync,
  callback and promise forms, and return Node's `BigIntStats` (BigInt
  numbers, nanosecond fields). The option was ignored, which broke WASI
  file access in napi-rs wasm builds such as rolldown and oxc. The callback
  forms also failed outright when given an options argument.
- **`node:wasi` serves preopened directories.** The shim dropped
  `preopens`, so wasm that reads files through WASI saw no filesystem;
  rolldown could not resolve any entry. It now passes the runtime's `fs` to
  the WASI implementation.
- **The isolated runtime is cross-origin isolated when its host is.** The
  sandboxed iframe now delegates the `cross-origin-isolated` permission, so
  on a host served with COOP/COEP the guest has `SharedArrayBuffer` and
  `crossOriginIsolated`, as a same-realm boot does. Before, an opaque origin
  never qualified (the permission's default allowlist is `'self'`), so under
  the default isolation no real worker thread could start and threaded wasm
  such as rolldown's could not run. Hosts without COOP/COEP are unaffected;
  the guest's origin stays opaque either way.
- **Real worker threads still start after guest code replaces
  `globalThis.Worker`.** napi-rs's `wasi-worker.mjs` (rolldown, oxc) runs as
  a worker_threads file in the page and assigns the guest `Worker` class to
  `globalThis`. The next eval-mode worker, such as one of vite's worker pools,
  then used that class with a `blob:` URL and failed with
  `ENOENT … stat '/home/project/blob:http:'`. The spawner now keeps the
  browser's own `Worker`, captured when the first process starts.

### Package

- `dist/src/parity-typecheck.*` is no longer published. It is the build-time
  type check against `@webcontainer/api`, an empty module no export reached,
  and its declaration file imported a package consumers do not have.

## 0.1.0-rc.5 — 2026-12-16

The `fs` API is now rooted at the workdir, as in `@webcontainer/api`: see
Breaking below and the migration guide.

### Breaking

- **`fs` paths are rooted at the workdir**, as in `@webcontainer/api`.
  `fs.readFile('/package.json')` now reads the workdir's `package.json`
  (it used to look at the container's real root and fail), `..` stops at
  the workdir, and `mount(tree, { mountPoint })` and `export(path)` follow
  the same rule: `mountPoint: 'mnt'` mounts at `<workdir>/mnt`, not `/mnt`.
  Paths that already start with the workdir (`/home/project/…`) keep
  working. Code that used `fs` for files outside the workdir, such as
  `/tmp`, must use `spawn` instead.

### Fixed

- **`npm install` installs the versions in `package-lock.json`.** It used
  to resolve every range against the registry and ignore the lock, so a
  project got the newest matching versions rather than the ones it was
  locked to: a lock pinning `ms@2.0.0` under `^2.0.0` installed 2.1.3. The
  locked versions are now used, also for `npm install <pkg>`. A lock that no
  longer satisfies `package.json` is ignored, as npm does.
- **HTTP over unix sockets.** `http.createServer().listen('/tmp/app.sock')`
  threw `Invalid port`, and `http.request({ socketPath })` ignored the
  socket and dialled localhost:80. Both now work: a request with
  `socketPath` reaches the server on that path, or fails with `ENOENT` on
  `connect` when nothing listens there, as in Node. A server on a path does
  not announce a port to the host.
- **A server on a unix socket path creates that path.** `listen(path)` on a
  `net` or `http` server now creates the socket file and `close()` removes
  it, so `existsSync` and `chmod` on the path work as in Node.
- **A worker file can await at the top level.** `new Worker('./w.mjs')`
  whose module used `await` outside a function failed with "await is only
  valid in async functions": worker files skipped the preparation every
  `require()`d module gets. rolldown 1.5's WASI worker is such a file.
- **A guest no longer leaves its globals in a Node host.** Running one
  `node` process under `@dyspel/webcontainer/node` left about 100 globals on
  the host (`window`, `document`, `location`, `require`, `HTMLElement`…), so
  the next `WebContainer.boot()` saw a `document` and failed on the browser
  path. Each guest now keeps the globals it adds; the host sees its own.
- **A second `boot()` without `teardown()` throws under the sandboxed
  boot too.** It used to start a second container in another iframe while
  same-realm threw; both now throw the same error, and two concurrent
  `boot()` calls cannot both succeed.
- **A `node` process sees the terminal size.** `spawn(…, { terminal })`
  sets `process.stdout.columns`, `rows` and `getWindowSize()`, and
  `process.resize()` updates them and emits `'resize'` on stdout and stderr
  and `SIGWINCH` on `process`, as a real terminal does. The interactive
  shell passes its size and its resizes to the command in the foreground.
  `node` used to report 120 × 40 whatever the terminal was.
- **Built-in members used by popular packages.** `child_process.execFileSync`,
  `EventEmitter.init` and `EventEmitterAsyncResource`, `process.domain`,
  `process.ref`/`unref`, `stream.destroy`, the `http2` settings codec and
  `sensitiveHeaders`, `dns.Resolver` and `dns.promises.Resolver`,
  `fs.openAsBlob`, `fs.mkdtempDisposableSync`, `util.getSystemErrorMessage`
  and `getSystemErrorMap`, `vm.createScript`, `url.fileURLToPathBuffer` and
  the `UV_DIRENT_*` constants, among others. Each behaves as in Node 24 (a
  row per member in the Node differential).
- **More of Node's built-in surface.** `perf_hooks.createHistogram`,
  `monitorEventLoopDelay` and `eventLoopUtilization`; `console.createTask`
  and `context`; `util.getCallSites`, `MIMEType` and `MIMEParams`;
  `url.URLPattern`; `worker_threads.threadName` and `locks`; the remaining
  `dns` record functions (they fail with `ENOTIMP`, as `resolveTxt` already
  did) and `lookupService` for loopback; `fs.statfs`, `fs.glob` /
  `globSync` / `promises.glob` and `fs/promises.watch`;
  `stream.duplexPair` and `setDefaultHighWaterMark`; `crypto.checkPrime`,
  `generatePrime`, `getCipherInfo` and the `Hash`, `Hmac`, `Cipheriv`,
  `Decipheriv`, `Sign` and `Verify` classes; `util.types.isKeyObject`;
  `module.findPackageJSON` and the source-map support switches;
  `process.setuid` and the other identity setters (they fail with `EPERM`
  unless the id is the container user's), `threadCpuUsage`, `finalization`
  and `openStdin`; `readline/promises.Readline`; `http.ClientRequest`. Each
  has a row in the Node differential. 98 of Node's 1,204 built-in members
  are still missing, down from 212; the capability matrix gives the reason
  for each. `child_process.spawnSync` now
  quotes its arguments, so one containing a space stays one argument.
- **ESM imports accept `file:` URLs.** `import x from 'file:///…/h3/dist/index.mjs'`
  failed with "Cannot find module", because the import became a CommonJS
  `require()` of the URL. nitro's dev bundle imports its dependencies that
  way, so every nuxt dev request answered 500. `require('file:…')` still
  fails, as in Node.
- **`listen(0)` and `listen()` bind an ephemeral port.** Port 0 was
  registered as port 0, so a second `listen(0)` failed with `EADDRINUSE`
  (nuxt's dev worker listens on port 0). Each server now gets its own free
  port from 32768–60999, reported by `address().port`, for both `http` and
  `net`.
- **A server's incoming request can be piped.** `req.pipe(dest)`,
  `unpipe()` and `for await (const chunk of req)` were missing, so proxies
  built on `req.pipe(http.request(…))` (httpxy, http-proxy, nitro's dev
  server) failed with "req.pipe is not a function". The same applies to a
  client response (`res.pipe(…)`).
- **`net` serves unix socket paths.** `server.listen('/tmp/x.sock')` (or
  `{ path }`) used to fail with "Invalid port: NaN", and
  `net.createConnection(path)` was refused outright. A server can now listen
  on a path, `address()` returns it, clients reach it with
  `net.createConnection(path)`, `net.connect({ path })` or
  `socket.connect({ path })`, a second listen on the same path is
  `EADDRINUSE`, and a path nobody serves is `ENOENT`. nuxt's dev server talks
  to its vite-node server this way.
- **Socket data arrives as `Buffer`s.** In-container sockets emitted plain
  `Uint8Array`s, so `String(chunk)` gave comma-separated byte values and
  `Buffer.isBuffer(chunk)` was false.
- **nuxt dev no longer answers with a fake page.** A package patch answered
  every request to `nuxi dev` with hard-coded "Starting Nuxt..." HTML, which
  made the nuxt dev rows look green while nuxt's own handler was never
  installed. It is removed. nuxt dev still does not render its pages (see the
  capability matrix), but a request now gets nuxt's real answer.
- **`zlib` decompresses brotli.** `brotliDecompressSync`, `brotliDecompress`,
  `createBrotliDecompress` and `new BrotliDecompress()` decode with Google's
  reference decoder (about 61 KB gzipped); they used to throw. A cut-off
  stream fails with Node's "unexpected end of file". Brotli compression is
  still unavailable and now fails with `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`:
  a real encoder costs about 440 KB gzipped.
- **`url.fileURLToPath` decodes the path.** `file:///a/b%20c` gave
  `/a/b%20c`, and a query or hash stayed in the path; it now returns
  `/a/b c` and rejects a remote host or an encoded `/`, as Node does.
- **Shell words join their quoted parts.** `--name="a b"`, `foo"bar"` and
  `'it'\''s'` were split into several arguments; adjacent unquoted, single-
  and double-quoted parts now form one word, and `\$` stays literal.
- **`AsyncLocalStorage` keeps its store across `await`, timers and
  `process.nextTick`.** It was lost at the first native `await` and in every
  timer callback, so request-scoped loggers, tracers and `next/headers`-style
  APIs read `undefined`. Once an instance exists, modules are loaded with each
  `await` instrumented to restore the stores on resume, and timer and
  `nextTick` callbacks run with the stores current when they were scheduled.
  Code compiled at run time (`new Function`, `eval`) is not instrumented.
- **A preview page's WebSocket reaches the guest under the sandboxed
  boot.** The host's Service Worker bridge had no upgrade handler there,
  so an HMR client or a live app's socket was closed with 1011; it is now
  forwarded to the guest's server, as same-realm does. A socket the host
  page itself opens to a preview URL still cannot connect, in either mode.
- **Preview URLs keep working after the host page reloads.** The Service
  Worker accepted the bridge only from the first page that booted a
  container, so after a reload (a dev server's full reload included) every
  preview request hung. A new page now takes over when the old one is gone;
  a live owner still keeps the bridge.
- **`fs.watch` on a relative path or `'/'` sees writes made by guest
  processes.** It compared the path as given with the kernel's absolute
  path, so it only matched when both happened to be absolute.

## 0.1.0-rc.4

Something to run straight after `npm install`, and the shell bugs that
running it turned up.

### Package

- **`npx webcontainer`** opens a shell inside a new container in your
  terminal. `npx webcontainer examples` lists the examples and
  `npx webcontainer example <n>` runs one; a script piped into the command
  runs in the container, like `bash < script.sh`.
- **Eight runnable examples** in `examples/`: hello, files, npm install,
  shell, stdin, watch, server, export. Each runs with
  `node node_modules/@dyspel/webcontainer/examples/<file>`, and the release
  checks run every one against the packed package.
- **The documentation ships in the package**, under `docs/`.

### Shell

- **`grep` reads its files.** `grep pear fruit.txt` searched empty input and
  found nothing. It now reads its files, matches regular expressions, and
  takes `-i -v -c -n -l -q -w -F -e`.
- **Scripts of several lines run.** `jsh -c` with more than one line printed
  nothing or passed the later lines to the first command as arguments. Lines
  now run in order, with variables, `cd`, `$?` and `exit` carried from one to
  the next. `$?` after `;` was empty and is now the previous status.
- **Type-ahead is kept**: lines typed or pasted while a command runs are
  handled at the next prompt instead of being lost.

### Fixed

- **No runtime diagnostics in a program's errors.** A module that threw, or
  called `process.exit()` while loading, also printed `[diag] evalModule
  failed …` with a stack and part of its source. That now needs
  `WC_DEBUG_EVAL=1`.

The kernel grows by about 46 KB for regular expressions, to about 200 KB
gzipped.

## 0.1.0-rc.3

Installing the package and running the README's quick start with `node`
printed "WASM module not found. Using stub kernel for development." and
nothing else. This release makes Node.js work out of the box, and checks the
README's examples against the package as published.

### Node.js

- **`WebContainer.boot()` from the main entry loads the real kernel in Node.**
  It reads the kernel from the installed package; before, it tried to fetch it
  and fell back to a stub.
- **No silent stub kernel.** If the kernel cannot be loaded, `boot()` rejects
  with the reason, in Node and in browsers.
- **Guest code no longer takes over the host's `process`, `console` and
  `Buffer`.** After a guest script ran, the host's `console.log` printed
  nothing, `process.pid` was `1`, and a guest's `process.exit()` could end the
  host. Each guest now has its own, and the host's are unchanged before and
  after. This needs `process.getBuiltinModule()`, so `engines.node` is now
  `>=20.16` (was `>=18`).
- **No internal log lines in your output**: the kernel's "Initialized" line
  and a render diagnostic are gone, as is a wasm-bindgen deprecation warning.

### Shell

- **Variables, `~` and globs are expanded** in `jsh -c` and the interactive
  shell: `echo $HOME`, `ls *.js` and `"$NAME"` work, with POSIX quoting rules.
- **The interactive shell keeps variables**: `X=5`, `export X=5`, `unset X`,
  and `NODE_ENV=production node app.js` for one command; pipelines and
  redirects typed into it now run.
- **New commands**: `sort`, `uniq`, `cut`, `tr`, `basename`, `dirname`, `seq`.
- **`wc -l`, `-w` and `-c`** now count what they say, and **`ls file`** lists
  a file instead of failing.
- **`node -v`, `node --version` and `npm -v`** print versions instead of an
  error.

### Package

- **A full README on npm**, with examples for files, `npm install`, the shell,
  stdin, file watching, servers and export. The release checks run each
  example against the packed package with plain `node`, and check that the
  host's globals survive.
- **A terminal example** (`examples/terminal`), alongside the playground, IDE
  and server-resident examples.

## 0.1.0-rc.2 — 2026-12-15

The default sandboxed boot now answers like `isolation: 'same-realm'`. A
probe of rc.1, installed from npm and run in Chromium, found the sandbox
dropping options and events and hanging on `teardown()`, and found a few
things broken in both modes. Every item below is checked by a new browser
test, `tests/api-parity-browser.test.ts`, which runs the same calls in both
modes and fails if the results differ or are not the documented ones. It
now gates every publish.

### Fixed under the default sandboxed boot

- **`teardown()` never resolved**, the iframe stayed, and `fs` calls after it
  hung. It now resolves (within five seconds even if the sandbox does not
  answer) and removes the iframe; running processes exit with `-1` and later
  calls reject.
- **Boot options were ignored.** `workdirName` had no effect and
  `container.workdir` always said `/home/project`; `previewUrlFormat` and
  `forwardPreviewErrors` did nothing. All three now apply.
- **`spawn` options were dropped**: `output: false` still streamed output,
  and `timeout` and `signal` never killed the process.
- **`fs.writeFile()` ignored the encoding** of a string (`'hex'`, `'base64'`,
  …), and `fs.mkdir({ recursive: true })` resolved with `undefined` instead
  of the path.
- **`fs.readdir()` options** were dropped: `{ withFileTypes: true }` returned
  plain names, so `entry.isDirectory()` threw, and `encoding: 'buffer'`
  returned strings.
- **The `xdg-open`, `code` and `error` events never arrived**, and the `port`
  event's URL began with `null/` instead of the page's origin.

### Fixed in both modes

- **`fs.rm(path, { force: true })` threw ENOENT** on a missing path.
- **A relative `spawn` `cwd` ran nowhere**: `{ cwd: 'sub' }` printed `sub` for
  `pwd` while file operations looked in `/sub`. It now runs in
  `<workdir>/sub`.
- **The `port` event never reported `'close'`.** It now does when a server
  closes, and when the process that owned it is killed; `kill()` used to
  leave that server registered on its port.
- **`fs` calls after `teardown()`** kept working in same-realm. They reject,
  as in the sandbox.

### Added

- **An `error` event when the Service Worker fails to register**, with the
  reason. Without the worker, preview URLs do not load; until now the page
  only got a console warning.

### Still different

Listed in [docs/MIGRATION.md](docs/MIGRATION.md#differences): absolute `fs`
paths and a relative `mountPoint` start at the root rather than the workdir,
a `node` process does not see the terminal size, a second sandboxed `boot()`
does not throw, `coep` is ignored, and `fs` errors differ in shape between
the modes.

### Build

- CI installs `rustfmt` and `clippy`, and pins `wasm-bindgen` (CLI and
  crate) to 0.2.117; `Cargo.lock` is committed.

## 0.1.0-rc.1 — 2026-12-14

First published version. A release candidate for 0.1.0:

```bash
npm install @dyspel/webcontainer@next
```

### What is in it

- **`WebContainer` with the shape of `@webcontainer/api`**: `boot`, `mount`,
  `fs`, `spawn`, `on('server-ready')`, `teardown`. The differences are
  listed in [docs/MIGRATION.md](docs/MIGRATION.md).
- **Sandboxed by default.** In a browser, `boot()` runs the container in an
  opaque-origin iframe with no access to the host page's cookies, storage or
  DOM. `boot({ isolation: 'same-realm' })` opts out. See
  [docs/isolation.md](docs/isolation.md).
- **A Rust/WASM kernel**: virtual filesystem, processes, shell, virtual
  networking, and a service worker that answers preview URLs for servers
  running inside the container.
- **A Node.js runtime inside the container**: CommonJS and ES modules, 82%
  of Node 24's built-in module members, `npm install` against the public
  registry, TypeScript and JSX through esbuild-wasm.
- **A Node host**: `@dyspel/webcontainer/node` boots the same runtime in a
  Node process, and `@dyspel/webcontainer/remote-client` drives a
  server-resident container from a browser.

What has been measured, and against what, is in
[docs/CAPABILITY-MATRIX.md](docs/CAPABILITY-MATRIX.md). It is the place to
check before relying on a framework or a Node API.

### Packaging

- The tarball holds `dist/` and `wasm/` only, without source maps or tests.
- The kernel binary and the sandbox runtime bundle are the committed files
  the test suite ran against; publishing does not rebuild the kernel.
- A consumer app needs two response headers, the service worker at its site
  root, and for production builds a copy of esbuild-wasm. The steps are in
  the [package README](packages/webcontainer/README.md).

### Known limits of this candidate

- Tested with Vite 5 as the consumer's bundler; others are untested.
- On Node the guest runs in the host process's realm. After a guest script
  has run, the host's `console.log` no longer reaches the real stdout.
- The limits of the runtime itself are in the
  [README](README.md#known-limitations).
