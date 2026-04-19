# Iframe isolation

This document explains the cross-origin iframe isolation system: the only way
to run **untrusted code** (AI-generated, user-pasted, arbitrary npm packages)
without giving that code full access to your host page's cookies, storage,
and DOM.

Read [`SECURITY`](#security-model-tldr) first. Then pick the section that
matches what you're doing: [using it](#using-bootisolated),
[how it works](#architecture), or
[extending it](#extending-the-wire-contract).

---

## Security model (TL;DR)

The default `WebContainer.boot()` runs guest code **in the same JavaScript
realm as your host page** via `new Function(source)`. That means any npm
package — including transitive dependencies — can call `document.cookie`,
`fetch(...)` as your origin, and read host `localStorage`. There is no
security boundary in default mode; it's fast, but only safe for code you
fully trust.

`WebContainer.bootIsolated({ runtimeSource })` creates a sandboxed iframe
with `sandbox="allow-scripts"`, **deliberately omitting `allow-same-origin`**.
That single omission forces the browser to treat the iframe as a unique
opaque origin. Guest code inside cannot:

- read `document.cookie` of the host page
- read host `localStorage` / `sessionStorage` / `indexedDB`
- read or modify the host DOM
- issue authenticated `fetch` to your origin (no ambient cookies)
- register a Service Worker at your origin

It **can** still:

- run arbitrary JavaScript CPU work
- issue outbound `fetch` to arbitrary origins (no credentials)
- consume memory / CPU (DoS your tab if you don't cap it)

The isolation boundary is the iframe's opaque origin, which the web platform
enforces in the browser's process model. That is the same boundary that keeps
`<script src="https://evil.example/...">` from reading your cookies when
your CORS is set up correctly.

| Mode | Realm | Can read host cookies? | Can read host DOM? | When to use |
|------|-------|------------------------|--------------------|-------------|
| `boot()` (default) | shared | yes | yes | trusted code only |
| `bootIsolated()` | opaque iframe | **no** | **no** | untrusted code |

---

## Using `bootIsolated`

### 1. Bundle the runtime-host

`bootIsolated` takes a string argument `runtimeSource` — the text of the
compiled guest runtime. The host hands this to the iframe at boot time; the
iframe never fetches code from a URL.

Vite recipe:

```ts
// vite.config.ts
export default {
  build: {
    rollupOptions: {
      input: {
        app:            'src/main.ts',
        'runtime-host': 'node_modules/@dyspel/webcontainer/dist/runtime-host.js',
      },
      output: { format: 'iife', entryFileNames: '[name].js' },
    },
  },
};
```

Then in your app code:

```ts
import runtimeSource from './dist/runtime-host.js?raw';
```

The `?raw` query (Vite) or the equivalent in your bundler loads the file as
a string, which is exactly what `bootIsolated` wants.

### 2. Boot

```ts
import { WebContainer } from '@dyspel/webcontainer';
import runtimeSource from './dist/runtime-host.js?raw';

const container = await WebContainer.bootIsolated({ runtimeSource });
```

**Outbound network is blocked by default.** The iframe's CSP now sets
`connect-src 'none'`, so guest code cannot `fetch()`, open WebSockets, or
stream EventSource to anywhere. This is what you want for *truly* untrusted
code: it prevents the side-channel exfiltration risk called out in the
threat model below.

To let the guest reach specific origins (e.g. the npm registry), pass an
allowlist:

```ts
await WebContainer.bootIsolated({
  runtimeSource,
  connectSrc: ['https://registry.npmjs.org', 'https://unpkg.com'],
});
```

For internal-tooling use-cases where you trust the guest with outbound
traffic, pass `connectSrc: '*'` — but then you lose the side-channel
protection.

`container` is an `IsolatedWebContainer` — its public API is (almost) the
same as the regular `WebContainer`:

```ts
await container.mount({ 'index.js': { file: { contents: 'console.log(1)' } } });
const proc = await container.spawn('node', ['index.js']);
for await (const chunk of proc.output) console.log(chunk);
await proc.exit;
```

### 3. Stay safe

Even inside the iframe, pair isolation with:

```bash
npm install --ignore-scripts   # skip postinstall hooks from third-party packages
```

`--ignore-scripts` closes the most direct supply-chain path: a malicious
npm package running arbitrary code the moment you install it.

### What doesn't work in isolation mode

These APIs throw with a clear error rather than silently misbehave:

| API | Why it's blocked |
|-----|------------------|
| `container.getPersistence()` | IndexedDB / OPFS live in the host origin; the iframe cannot reach them. Export/import via `container.export()` + `container.mount()`. |
| `container.setPreviewScript()` | Cross-origin script injection into host-page iframes isn't reachable from the sandbox. Inline preview hooks at mount time instead. |
| `container.fs.watch()` | Streaming subscriptions aren't plumbed over RPC yet. Poll `fs.readdir` or `fs.readFile` as a workaround. |

---

## Architecture

```
host page realm                     sandboxed iframe (opaque origin)
┌──────────────────────┐            ┌────────────────────────────────┐
│ IsolatedWebContainer │            │ bootstrap srcdoc (tiny, CSP    │
│  ├─ fs (proxy)       │            │  default-src 'none')           │
│  ├─ spawn (proxy)    │            │   ↓ eval(runtimeSource)        │
│  └─ on (local emit)  │            │ startRuntimeHost(container)    │
│         ▲            │            │   ├─ real WebContainer         │
│         │            │            │   ├─ WASM kernel               │
│     MessagePort ◄────┼── channel ─┼──►  MessagePort                │
└──────────────────────┘            └────────────────────────────────┘
```

### Boot sequence

1. **Host** creates an `<iframe sandbox="allow-scripts">` with a small
   `srcdoc` bootstrap. No `allow-same-origin` → iframe is an opaque origin.
2. **Iframe bootstrap** attaches a `message` listener, then posts
   `iframe-ready` to the parent.
3. **Host** creates a `MessageChannel`. Posts `{ kind: 'module',
   runtimeSource }` to the iframe with `port2` in the transfer list.
4. **Iframe bootstrap** stashes `port2` at `window.__webcontainerPort` and
   evals `runtimeSource` via `new Function`. The eval'd code calls
   `startRuntimeHost(container)`, which picks up the port and begins the
   RPC handshake.
5. **Both sides** run `negotiate()` — a three-way hello that confirms both
   ends have live message listeners before real traffic flows.
6. **Host** wraps `port1` in an `Rpc` instance; `IsolatedWebContainer`
   constructor subscribes to guest events and returns.

### Wire format

The request/response/event envelope lives in `src/isolation/rpc.ts`:

```ts
type RpcEnvelope =
  | { kind: 'req'; id: number; method: string; payload: unknown }
  | { kind: 'res'; id: number; ok: true;  value: unknown }
  | { kind: 'res'; id: number; ok: false; error: { message: string; stack?: string } }
  | { kind: 'evt'; topic: string; payload: unknown }
  | { kind: 'hello' } | { kind: 'hello-ack' };
```

Method names and payload shapes are in `src/isolation/wire.ts` — both host
and guest import the exact same constants so they can't drift.

### File paths

| File | Role |
|------|------|
| `src/isolation/rpc.ts`               | `Rpc` class + `negotiate()` over any `PortLike` |
| `src/isolation/iframe-host.ts`       | Creates the sandbox iframe, hands over the port |
| `src/isolation/wire.ts`              | Shared method names + payload types (RPC, EVT) |
| `src/isolation/runtime-host.ts`      | Guest entry point — runs inside the iframe |
| `src/isolation/isolated-container.ts`| Host-side proxy with WebContainer-shaped API |

---

## Extending the wire contract

Adding a new method (say `fs.chmod`):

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

3. **Expose from the host proxy** in
   `src/isolation/isolated-container.ts`:
   ```ts
   async chmod(path: string, mode: number) {
     await rpc.send(RPC.FsChmod, { path, mode });
   }
   ```

4. **Add a test** in `tests/isolated-container.test.ts` covering the
   round-trip with the mock port pair.

Rules of thumb:

- Keep payloads JSON-structured-clonable. Binary data goes as base64
  strings (see `fs.readFile`/`fs.writeFile`) so the wire stays debuggable.
- Events (`rpc.emit`) are fire-and-forget. Use them for notifications,
  not for anything where the host needs acknowledgement.
- When an API can't honestly be forwarded, throw from the proxy with a
  message explaining why rather than adding a silent no-op.

---

## What's not (yet) isolated

Follow-ups tracked separately:

- **`fs.watch` over RPC.** Needs a subscription wire method that turns into
  a `ReadableStream<WatchEvent>` on the host. Design is straightforward; the
  blocker is making the stream survive guest termination cleanly.
- **`setPreviewScript` equivalent.** Requires a host-side script-injector
  that the guest can direct via RPC, because the sandbox can't touch host
  iframes directly.
- **Persistence bridging.** An explicit `exportSnapshot` / `importSnapshot`
  RPC so snapshots can cross the boundary and be re-homed in host IndexedDB.
- **Browser E2E tests.** Unit tests run over a mock port pair; we do not
  yet exercise the real iframe path in Playwright.

---

## Threat model: what this does NOT protect against

Opt-in iframe isolation stops **origin-level attacks**. It does not stop:

- **CPU/memory DoS.** Guest code can busy-loop and eat your tab's resources.
  Cap with `timeout` on `spawn()` and a tab-level watchdog.
- **Outbound side-channel exfiltration.** Even with cookies unreachable,
  any allowed outbound `fetch` lets guest code encode information in the
  *request itself* (URL path, headers, body) and ship it to an attacker
  server. The browser's CORS rules prevent reading the *response*, but the
  request still fires. The default `connect-src 'none'` blocks this; any
  allowlist you open weakens it. If you're running genuinely untrusted code,
  keep `connect-src 'none'` and proxy network access explicitly through RPC.
- **Social-engineering the user.** An iframe can render visible UI; if your
  host embeds it visibly, guest code can still draw a convincing phishing
  form. Keep the runtime iframe `display: none` (we do by default).
- **Vulnerabilities in the browser itself.** If the browser has a sandbox
  escape, no web-platform mechanism helps. Keep browsers up to date.
