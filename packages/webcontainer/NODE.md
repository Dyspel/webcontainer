# `@dyspel/webcontainer` on Node.js

Run the same WebContainer runtime that ships for browsers, on a Node
host. Two product shapes are supported:

1. **In-process containers** — `bootNode()` returns a `WebContainer`
   exactly like the browser build. Useful for CI, local pipelines,
   server-side build farms, anything that wants a JS sandbox with a
   working `npm install` + `http.createServer`.
2. **Thin browser client + heavy server** — `startNodeRpcServer()`
   accepts WS connections; each connection drives its own server-
   resident container. Browsers connect via
   `@dyspel/webcontainer/remote-client`. The WASM kernel lives on the
   server; tabs only pay for the wire protocol.

Both shapes share four primitives, listed here from inside-out.

---

## `WebContainer.boot()` in Node

`import { WebContainer } from '@dyspel/webcontainer'` works in Node as it
does in a browser: `boot()` reads the kernel from the installed package. If
the kernel cannot be loaded, `boot()` rejects with the reason.

Guest code runs in the host's process, but it gets its own `process`,
`console` and `Buffer`: `process.exit()`, `process.pid` (1), a replaced
`console.log` or `process.stdout.write` in a guest stay in that guest, and
the host's are the same before and after. This is not a security boundary:
guest code can still reach the host through other globals. Run code you do
not trust in a separate process, or in a browser, where `boot()` is
sandboxed.

## `@dyspel/webcontainer/node`

The Node entrypoint. Reads the kernel WASM from disk (no `file://`
fetch hassle), skips Service Worker registration, and exposes the same
`WebContainer` class.

```ts
import { bootNode, precompileNodeKernel } from '@dyspel/webcontainer/node';

await precompileNodeKernel();        // optional: warms the WASM cache
const container = await bootNode();  // returns a WebContainer
await container.mount({ /* FileSystemTree */ });
const proc = await container.spawn('node', ['-e', 'console.log(1)']);
```

The container's API is unchanged from the browser build — `fs`,
`spawn`, `mount`, `on('server-ready')`, `previewUrl`, etc.

**Multi-tenant on Node.** Unlike the browser (one container per page),
Node hosts can boot N containers concurrently. Each container owns its
own NetworkBridge so two tenants can both `http.createServer().listen(5173)`
without colliding.

---

## `startNodePreviewServer(container, options)`

Replaces the browser's Service Worker HTTP intercept. Subscribes to
`container.bridge.onPortReady()`; for every guest port that opens,
stands up a real `http.Server` (or `https.Server` when `options.tls`
is set) that dispatches inbound requests through the container's
NetworkBridge.

```ts
import { bootNode, startNodePreviewServer } from '@dyspel/webcontainer/node';

const container = await bootNode();
const previews = startNodePreviewServer(container, {
  host: '0.0.0.0',
  mapPort: (guestPort) => guestPort,  // identity, or () => 0 for ephemeral
  onReady: (port, url) => console.log(`preview at ${url}`),
  // tls: { key, cert },              // optional HTTPS
});
```

WebSocket upgrades go through the `ws` package's `WebSocketServer` in
noServer mode: RFC 6455 framing, fragmentation, masked-frame
enforcement, ping/pong, **subprotocol echo** (Vite HMR's `vite-hmr`
and socket.io rely on this).

---

## `startNodeRpcServer(options)`

WS RPC server. One WS connection = one server-resident container.

```ts
import {
  startNodeRpcServer,
  startNodePreviewServer,
} from '@dyspel/webcontainer/node';

const rpc = await startNodeRpcServer({
  port: 0,
  host: '0.0.0.0',
  onContainerReady: (container) => {
    // Per-session host wiring. Return a disposer + optional
    // mapHostUrl so server-ready events carry the host URL.
    const previews = startNodePreviewServer(container, {
      host: '0.0.0.0',
      mapPort: () => 0,
    });
    return {
      dispose: () => { void previews.close(); },
      mapHostUrl: (port) => previews.listeners.get(port)?.url,
    };
  },
});
```

The protocol uses binary WS frames for bulk payloads (`fs.writeFile`,
`fs.readFile`, `spawn.stdin`, `process.output`) — no base64 inflation
— and text frames for control. Back-pressure-aware on push frames so a
chatty `vite` dev server at a slow client doesn't blow up
`ws.bufferedAmount`.

---

## `@dyspel/webcontainer/remote-client`

Browser / Node client. Drives a server-resident container over WS.

```ts
import { connectRemoteContainer } from '@dyspel/webcontainer/remote-client';

const remote = await connectRemoteContainer('ws://host:8902/');
await remote.mount({ /* FileSystemTree */ });
const proc = await remote.spawn('npm', ['install']);
await proc.exit;

remote.on('server-ready', (port, guestUrl, hostUrl) => {
  // hostUrl is the URL the host preview transport bound on
  // (only set when the server runs `startNodePreviewServer`).
  iframe.src = hostUrl ?? guestUrl;
});
```

The exposed API is intentionally a subset of `WebContainer` — `fs.*`,
`spawn`, `mount`, `on('server-ready'|'port'|'error')`, `close`. Stdin
is exposed on the returned `RemoteProcess.stdin`. `previewUrl()` and
other browser-only helpers are not proxied; use `hostUrl` from the
event.

---

## Worked example

See [`examples/server-resident-container/`](../../examples/server-resident-container/).
The end-to-end test (opt-in via `WC_RUN_SERVER_RESIDENT_E2E=1`) mounts
a Vite app, runs `npm install` + `npm run dev` on the server side,
listens for `server-ready`, and asserts the host preview URL returns
the guest's HTML. The browser flow at `examples/.../index.html`
exercises the exact same wire protocol.

---

## What's NOT yet supported

These are deliberate gaps in the current cut. Each is an additive
change to the protocol — none requires a redesign:

- **Reconnect / resume.** A dropped WebSocket loses all in-flight
  processes on the client side. Resume needs an event log and snapshots
  on the server; the RPC server has neither yet.
- **Multi-tenant isolation at the OS level.** N containers in one Node
  process share host RAM and CPU. There's no per-tenant quota / cgroup
  / memory cap. Production deployments should colocate one container
  per host process or use an external orchestrator.
- **Binary client→guest WS messages on the preview transport.** The
  guest `worker/builtins/ws.ts` emits `'message'` without an `isBinary`
  flag, so user code can't distinguish text from binary on inbound
  frames. Vite HMR uses text frames so the path works for the common
  case; non-text inbound is a documented gap.
- **Auth.** `NodeRpcServerOptions.authorize` lets you gate the WS
  handshake on headers; there's no built-in token, rate-limit, or TLS
  termination. Run behind a reverse proxy if exposing publicly.
- **Real Node subprocesses.** Guest `node`/`npm` execution still runs
  through the WASM kernel + JS polyfill stack — `bootNode` does not
  give you native Node performance for guest scripts. Adding a
  fast-path is a separate, larger project (it breaks browser parity for
  those calls).

---

## Node version support

Node.js 20.16 or later (`engines.node` is `>=20.16`). Keeping each guest's
`process`, `console` and `Buffer` apart from the host's uses
`process.getBuiltinModule()`, which Node 20.16 added. The test suite and
the release checks run on Node 24; the README examples are also checked on
Node 20.16.
