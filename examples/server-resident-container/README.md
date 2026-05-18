# Server-resident WebContainer demo

Thin browser tab + heavy server. The WebContainer kernel runs in
Node; the browser only speaks the wire protocol over WebSocket.
`npm install`, Vite, and every spawned process execute on the
server — the tab pays nothing for the WASM kernel.

```
Browser tab                Node host
┌──────────┐    WS RPC    ┌──────────────────────┐
│ thin     │ ─────────────│ NodeRpcServer        │
│ client   │              │   ↳ WebContainer     │  ← WASM kernel here
│ iframe ←─┼────HTTP/WS───│   ↳ NodePreviewServer│  ← preview transport
└──────────┘              └──────────────────────┘
```

## Run it

```sh
npm install
npm start
```

Opens at <http://localhost:8901>. Click "boot remote container".

The server logs the host-side preview URL when the inner Vite dev
server is ready; the browser receives the same URL over the wire and
iframes it.

## How it works

- `server.ts` boots `NodeRpcServer` on 8902 and serves a static HTML
  bundle on 8901. The `onContainerReady` callback attaches a
  `NodePreviewServer` to each session's container; its `mapHostUrl`
  returns the host TCP URL the preview transport bound on.
- `app.ts` is the browser client. It calls
  `connectRemoteContainer(ws://...)`, mounts an inline Vite template,
  runs `npm install` + `npm run dev`, listens for `server-ready`, and
  iframes the announced `hostUrl`.
- The protocol uses binary WS frames for file/process payloads — no
  base64 inflation — and back-pressure-aware push frames so a chatty
  Vite startup doesn't blow up `ws.bufferedAmount` at a slow client.

## The e2e test

`test/e2e.test.ts` runs the same flow as the browser, but uses the `ws`
package's WebSocket so vitest can drive it without Playwright. Opt-in:

```sh
WC_RUN_SERVER_RESIDENT_E2E=1 npm test
```

The wire protocol is identical to what a browser tab speaks; if this
passes the demo runs in Chrome too.

## What this proves vs. the in-tab WebContainer

Same API surface (`fs`, `spawn`, `mount`, `on`), but with the kernel
+ all guest processes off the browser thread. Concretely: a tab can
host an IDE-like UI while the heavy lifting (npm install, bundling,
LSP) runs on the server.

## Caveats

See [`packages/webcontainer/NODE.md`](../../packages/webcontainer/NODE.md)
for the full "what's not supported" list — reconnect/resume,
multi-tenant resource isolation, binary client→guest WS, auth — all
documented gaps with concrete next steps.
