# Iframe isolation

In a browser, `WebContainer.boot()` runs the container inside a sandboxed,
opaque-origin iframe. Guest code (your project, every npm package it installs,
their install scripts) cannot read the host page's cookies, storage or DOM.

This page covers the [security model](#security-model), how to
[choose a mode](#choosing-a-mode), the [network policy](#network-policy),
[what differs](#what-differs-from-same-realm) from same-realm, the
[architecture](#architecture), how to [extend the wire contract](#extending-the-wire-contract)
and the [threat model](#threat-model-what-this-does-not-protect-against).

---

## Security model

The iframe is created with `sandbox="allow-scripts"` and **without
`allow-same-origin`**. That omission makes the browser treat the iframe as a
unique opaque origin. Guest code inside it cannot:

- read `document.cookie` of the host page
- read host `localStorage` / `sessionStorage` / `indexedDB`
- read or modify the host DOM
- make requests that carry the host origin's identity (its `Origin` is `null`)
- register a Service Worker at the host origin
- reach the host's `WebContainer` object through globals

It can still:

- run arbitrary JavaScript and use CPU and memory
- make requests to the origins the [network policy](#network-policy) allows

| Mode | How to get it | Realm | Reads host cookies / storage / DOM | Use for |
|------|---------------|-------|:----------------------------------:|---------|
| Isolated | `boot()` in a browser (default) | opaque-origin iframe | no | anything untrusted |
| Same-realm | `boot({ isolation: 'same-realm' })`, and always on Node | the caller's realm | **yes** | code you fully trust |

In same-realm mode guest modules are evaluated in the realm that called
`boot()`. There is no boundary; the word "container" describes the filesystem
and process model only.

The boundary is exercised in a real browser by
`tests/isolation-escape-probe.test.ts` (attacker code tries cookies, storage,
DOM and fetch) and `tests/isolation-boot-browser.test.ts`.

---

## Choosing a mode

```ts
import { WebContainer } from '@dyspel/webcontainer';

// Browser: isolated. Resolves to an IsolatedWebContainer proxy.
const container = await WebContainer.boot();

// Explicit opt-out. Resolves to a WebContainer in the caller's realm.
const trusted = await WebContainer.boot({ isolation: 'same-realm' });
```

`BootOptions.isolation`:

| Value | Behaviour |
|-------|-----------|
| unset | Isolated when the realm has a DOM (`document.createElement` exists). Same-realm on Node and inside the guest runtime itself. |
| `'iframe'` | Require isolation. Throws where an iframe cannot exist. |
| `'same-realm'` | Run in the caller's realm. `'none'` is an alias. |

`boot()` with `isolation: 'same-realm'` is typed to return `WebContainer`;
otherwise the return type is `WebContainer | IsolatedWebContainer`. Both
classes expose the same shape for the shared methods, checked at compile time
by `_IsolatedSharesPublicApi` in `src/parity-typecheck.ts`.

### `WebContainer.bootIsolated(options?)`

`boot()` delegates to `bootIsolated()` when it isolates. Call it directly to
pass the isolation-specific options:

| Option | Default | Purpose |
|--------|---------|---------|
| `connectSrc` | host origin + `https://registry.npmjs.org` | CSP `connect-src` for the guest. See [network policy](#network-policy). |
| `wasmBytes` | fetched by the host from the package's `wasm/` asset | Kernel binary. Pass it when your bundler relocates the asset and the default fetch cannot find it. |
| `runtimeSource` | the bundle shipped in the package | Guest runtime source. Override only to run a custom guest runtime. |

Nothing needs to be bundled or served for the default case. The guest runtime
ships inside the package as a string (`src/isolation/runtime-bundle.generated.ts`,
built by `npm run build:runtime`), and the host hands it to the iframe together
with the kernel bytes over `postMessage`. `esbuild-wasm` is transferred the same
way when the host can fetch it; projects that do not bundle do not need it.

`bootIsolated()` throws if the kernel bytes cannot be fetched. It does not fall
back to a stub kernel.

---

## Network policy

The iframe document carries this CSP:

```
default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src <connectSrc>
```

`connect-src` is the only route out. Its default depends on the entry point:

| Entry point | Default `connect-src` |
|-------------|-----------------------|
| `WebContainer.boot()` / `bootIsolated()` | the host page's origin and `https://registry.npmjs.org`, so `npm install` works |
| `bootIsolatedIframe()` / `buildSrcDoc()` (low level) | `'none'` |

To seal the guest completely, or to widen it:

```ts
// No outbound requests at all. npm install from the guest will fail.
await WebContainer.bootIsolated({ connectSrc: "'none'" });

// A specific allowlist.
await WebContainer.bootIsolated({
  connectSrc: ['https://registry.npmjs.org', 'https://api.example.com'],
});

// No restriction. Guest code can then send data anywhere.
await WebContainer.bootIsolated({ connectSrc: '*' });
```

`connectSrc` is declared on `bootIsolated()`. `boot()` forwards its options
object to it, but `BootOptions` does not declare the field, so TypeScript
callers should use `bootIsolated()`.

### Reaching third-party APIs: `setOutboundHandler`

A request the guest makes itself comes from an opaque origin, so most
third-party APIs refuse it under CORS. `setOutboundHandler` gives the host a
seam instead: the guest's external requests are sent to the host over RPC, the
host performs them however it can (its own proxy, a server-side fetch), and
the response is sent back.

```ts
container.setOutboundHandler(async ({ url, method, headers, body }) => {
  const res = await fetch('/proxy', {
    method: 'POST',
    body: JSON.stringify({ url, method, headers }),
  });
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: new Uint8Array(await res.arrayBuffer()),
  };
});
```

Pass `null` to remove it. Loopback traffic to a port bound inside the
container never reaches the handler. The method has the same signature on
`WebContainer` and `IsolatedWebContainer`.

---

## What differs from same-realm

Everything on this list is implemented on the isolated proxy and crosses the
RPC boundary: `mount` (trees and binary snapshots), `export` (all formats,
with `includes` / `excludes`), `spawn` with all its options and the process
streams, every `fs` method and its options including `fs.watch`, every event
(`server-ready`, `port`, `error`, `preview-message`, `xdg-open`, `code`),
`previewUrl`, `setPreviewScript`, `getPersistence`, `setOutboundHandler`,
`teardown`, `workdir` and `path`. The boot options `workdirName`,
`previewUrlFormat`, `forwardPreviewErrors` and `observePreviews` are applied.

Preview observation (`previewLogs`, `openPreview`, `previewDom`,
`screenshotPreview`) runs host-side in both modes: preview pages are served
on the host origin and report to the host window, and the host adds the
observer script to their HTML on its way to the Service Worker. Only
`fetchPreview` crosses the channel (`preview.fetch`, which answers errors
with their `code`). Against a guest bundle built before `preview.fetch`, the
proxy falls back to `http.dispatch`, where bodies cross as text.

`tests/api-parity-browser.test.ts` runs the same calls under both modes in
Chromium and fails if the results differ. The differences that remain:

| Area | Isolated behaviour |
|------|--------------------|
| `teardown()` | Returns a `Promise` (same-realm returns `void`). It resolves within five seconds even if the guest does not answer, and removes the iframe. |
| A second `boot()` without `teardown()` | Starts a second, independent container in its own iframe. Same-realm throws. |
| `fs` errors | Rejections are `Error` objects. Same-realm rejects with a plain string. |
| `reloadPreview()` | No-op. The sandboxed guest cannot reach preview iframes. |
| `getPersistence()` | Storage (IndexedDB / OPFS) lives in the **host** origin, because the sandbox has neither. The VFS state is read from and written to the guest over RPC. Same `PersistenceManager` class and options. |
| Preview URLs | The **host** page registers the Service Worker and forwards each captured request into the guest. URLs are byte-identical to same-realm. |
| WebSocket upgrades on preview URLs | **Forwarded** for sockets a preview page opens (an HMR client, a live app): the host bridge hands each to the guest's server over RPC, and frames travel both ways (`tests/api-parity-browser.test.ts`, "a preview page WebSocket"). A socket the **host page** opens to a preview URL never connects, in this mode or same-realm: a Service Worker cannot intercept a WebSocket handshake, and only preview pages carry the shim that routes it (`tests/p28c-ws-isolation.test.ts`). |
| `setShellExecutor()` | Not on the isolated proxy. Same-realm only. |
| `connectEthereumProvider()` | Not on the isolated proxy. Same-realm only. |
| `bridge` | Not on the isolated proxy. The network bridge lives in the guest. |

The bridge is tested by `tests/parity-isolation-bridge.test.ts`, which runs a
real guest kernel against the real host proxy, and
`tests/parity-isolation-selfcontained.test.ts`, which checks the CSP seal and
the integrity of the packaged runtime bundle.

---

## Architecture

```
host page realm                     sandboxed iframe (opaque origin)
┌──────────────────────┐            ┌────────────────────────────────┐
│ IsolatedWebContainer │            │ bootstrap srcdoc (small, CSP   │
│  ├─ fs (proxy)       │            │  default-src 'none')           │
│  ├─ spawn (proxy)    │            │   ↓ new Function(runtimeSource)│
│  ├─ on (local emit)  │            │ startRuntimeHost(container)    │
│  └─ Service Worker   │            │   ├─ real WebContainer         │
│         ▲            │            │   ├─ WASM kernel               │
│     MessagePort ◄────┼── channel ─┼──►  MessagePort                │
└──────────────────────┘            └────────────────────────────────┘
```

### Boot sequence

1. **Host** fetches the kernel bytes (and `esbuild-wasm` when available) from
   its own package assets.
2. **Host** creates a hidden `<iframe sandbox="allow-scripts">` whose `srcdoc`
   is a small inline bootstrap with the CSP above.
3. **Iframe bootstrap** attaches a `message` listener, then posts
   `iframe-ready` to the parent. The host waits up to 10 s for it.
4. **Host** creates a `MessageChannel` and posts
   `{ kind: 'module', runtimeSource, wasmBytes, esbuildWasmBytes, bootOptions }`
   to the iframe with `port2` in the transfer list. `bootOptions` carries
   what the guest acts on itself: `workdirName`.
5. **Iframe bootstrap** stores the port, the bytes and the options on
   `window` (`__webcontainerPort`, `__webcontainerWasmBytes`,
   `__webcontainerEsbuildWasmBytes`, `__webcontainerBootOptions`) and
   evaluates `runtimeSource` with `new Function`. On failure it posts
   `iframe-error` with the stack.
6. **Guest runtime** boots a real same-realm `WebContainer` on those bytes
   with those options and calls `startRuntimeHost(container)`, which takes
   the port.
7. **Both sides** run `negotiate()`, a three-way hello that confirms both
   ends are listening before real traffic flows.
8. **Host** wraps `port1` in an `Rpc` and constructs `IsolatedWebContainer`,
   which reads the guest's workdir (`info`) and applies `previewUrlFormat`
   and `forwardPreviewErrors` host-side, where preview URLs are built and
   preview pages post their messages. It then registers the host-side
   Service Worker.

### Wire format

The envelope lives in `src/isolation/rpc.ts`:

```ts
type RpcEnvelope =
  | { kind: 'req'; id: number; method: string; payload: unknown }
  | { kind: 'res'; id: number; ok: true;  value: unknown }
  | { kind: 'res'; id: number; ok: false; error: { message: string; stack?: string } }
  | { kind: 'evt'; topic: string; payload: unknown }
  | { kind: 'hello' } | { kind: 'hello-ack' };
```

Method names and payload types are in `src/isolation/wire.ts`. Host and guest
import the same constants.

| Direction | Methods (`RPC`) |
|-----------|-----------------|
| host → guest | `info`, `mount`, `export`, `teardown`, `spawn`, `exec`, `exec.kill`, `spawn.stdin`, `spawn.kill`, `spawn.resize`, `fs.readFile`, `fs.writeFile`, `fs.readdir`, `fs.mkdir`, `fs.rm`, `fs.rename`, `fs.exists`, `fs.watch`, `fs.unwatch`, `setPreviewScript`, `persist.export`, `persist.import`, `persist.readFile`, `persist.writeFile`, `http.dispatch`, `outbound.setRelay`, `preview.fetch`, `snapshot`, `snapshot.restore`, `snapshot.list`, `snapshot.delete`, `snapshot.diff`, `fork` |
| guest → host | `outbound.fetch` |

| Events (`EVT`, guest → host) | Payload |
|------------------------------|---------|
| `spawn.output` | `{ id, chunk }` |
| `spawn.exit` | `{ id, code }` |
| `exec.done` | `{ id, result }`: the final `ExecResult` of a process `exec({ waitForPort })` left running |
| `serverReady` | `{ port, pid, url }` |
| `port` | `{ port, state, url }` |
| `fs.watch.event` | one guest VFS watch event |
| `xdg-open` | `{ text }` |
| `code` | `{ type, event }` |
| `error` | `{ message }` |

The host rebuilds the `url` of `serverReady` and `port` on its own origin:
the guest's origin is opaque and prints as `null`.

### Source files

| File | Role |
|------|------|
| `src/isolation/iframe-host.ts` | Creates the sandbox iframe, builds the `srcdoc`, hands over the port |
| `src/isolation/rpc.ts` | `Rpc` class and `negotiate()` over any port-like object |
| `src/isolation/wire.ts` | Shared method names, event names and payload types |
| `src/isolation/runtime-entry.ts` | Entry point of the guest bundle |
| `src/isolation/runtime-host.ts` | Guest side: serves RPC from a real `WebContainer` |
| `src/isolation/isolated-container.ts` | Host side: the proxy with the `WebContainer` shape |
| `src/isolation/runtime-bundle.generated.ts` | The built guest bundle, committed |

---

## Extending the wire contract

Adding a method (say `fs.chmod`):

1. **Define the contract** in `src/isolation/wire.ts`:
   ```ts
   export const RPC = { …, FsChmod: 'fs.chmod' } as const;
   export interface FsChmodPayload { path: string; mode: number; }
   ```

2. **Implement on the guest** in `src/isolation/runtime-host.ts`:
   ```ts
   rpc.handle(RPC.FsChmod, async (p) => {
     const { path, mode } = p as FsChmodPayload;
     await container.fs.chmod(path, mode);
   });
   ```

3. **Expose from the host proxy** in `src/isolation/isolated-container.ts`:
   ```ts
   async chmod(path: string, mode: number) {
     await rpc.send(RPC.FsChmod, { path, mode });
   }
   ```

4. **Rebuild the guest bundle** with `npm run build:runtime` and commit
   `runtime-bundle.generated.ts`. The iframe runs that bundle, so a guest-side
   change that is not rebuilt does not exist at runtime.

5. **Add a test** in `tests/parity-isolation-bridge.test.ts`, which runs a
   real guest kernel against the real host proxy over a `MessageChannel`.

Rules of thumb:

- Keep payloads structured-clonable. Binary data crosses as base64 strings
  (see `fs.readFile` / `fs.writeFile`), which keeps the wire debuggable.
- Events are fire-and-forget. Use them for notifications, never where the
  host needs an acknowledgement.
- When an API cannot be forwarded honestly, throw from the proxy with a
  message saying why. Do not add a silent no-op.

---

## Threat model: what this does NOT protect against

Isolation stops origin-level attacks. It does not stop:

- **CPU and memory exhaustion.** Guest code can busy-loop. Cap processes with
  the `timeout` or `signal` spawn options and watch the tab.
- **Exfiltration through allowed origins.** Any origin in `connect-src` can
  receive data encoded in the request itself (path, headers, body). CORS
  hides the response from the guest, but the request is still sent. With the
  default policy those origins are your own and the npm registry; endpoints
  on your origin that act on unauthenticated cross-origin requests are
  reachable. Use `connectSrc: "'none'"` plus `setOutboundHandler` to put every
  outbound request under host control.
- **A permissive outbound handler.** `setOutboundHandler` runs in the host
  with the host's privileges. A handler that forwards any URL the guest asks
  for is an open proxy for guest code. Check the URL.
- **Phishing UI.** The runtime iframe is `display: none`, but preview iframes
  render guest-controlled pages. Treat what they show as untrusted.
- **Browser sandbox escapes.** No web-platform mechanism helps there. Keep
  browsers up to date.
- **Same-realm and Node.** Neither has a boundary. On Node, isolate at the
  process or container level.
