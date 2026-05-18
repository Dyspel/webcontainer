# @dyspel/teleport-stackblitz

Teleport adapter for StackBlitz's [`@webcontainer/api`](https://www.npmjs.com/package/@webcontainer/api). Streams kernel-style mutation events + periodic vfs snapshots from a live StackBlitz `WebContainer` running in the browser into a [`@dyspel/teleport-server`](../../teleport-server) backend, where they're persisted as a recoverable session log.

## What this is — and isn't

- **One-way bridge.** Browser (StackBlitz) → teleport-server. The server stores the events and exposes them via its HTTP + subscribe channels, but cannot push them back into a StackBlitz container (no inbound mutation hook in the SDK).
- **VFS + best-effort process/port state.** Snapshots use `kernel-export-v2`. The VFS portion (files, directories, symlinks) is authoritative; processes/ports/env are tracked client-side from the events we *did* observe (spawns done through the wrapper, ports announced by `container.on('port')`). Port pids are always 0 — StackBlitz doesn't attribute ports to a process. State that the SDK never reveals (in-flight HTTP requests, V8 heap, HMR client state) is not captured.
- **Direct-API mutations only.** Files written via `container.fs.writeFile(...)` are observable. Files written *by a spawned process* (e.g. `npm install` creating `node_modules/...`) are not. The adapter schedules a snapshot after each `spawn` completion to catch up via the snapshot path; that's the only mechanism.
- **No active execution on the server.** The teleport-server stores events; it does not re-run them. A second StackBlitz container can be primed from a snapshot via `container.mount(...)`, but live HMR / process state will not transfer.

If you need full kernel fidelity (processes, ports, env), use [`@dyspel/webcontainer`](../webcontainer) instead — it's stack-locked to our open-source WebContainer kernel but captures everything.

## Install

```bash
npm install @dyspel/teleport-stackblitz @webcontainer/api
```

## Usage

```ts
import { WebContainer } from '@webcontainer/api';
import {
  instrumentStackblitz,
  StackblitzTeleportClient,
} from '@dyspel/teleport-stackblitz';

const container = await WebContainer.boot();

const client = new StackblitzTeleportClient({
  url: 'wss://teleport.example.com',
  sessionId: 'my-session-id',
  token: process.env.NEXT_PUBLIC_TELEPORT_TOKEN,
  container, // used for snapshots
  // Skip default heavy dirs; tweak to your project.
  snapshotOptions: { skipPaths: ['/node_modules', '/.git', '/dist'] },
});

client.start();
await client.firstRecovery; // server has acknowledged the session

const wrapped = instrumentStackblitz(container, client, {
  // Trigger a vfs snapshot after each spawn exits — catches mutations
  // performed inside the spawned process (npm install, generators, etc).
  onProcessExit: () => client.notifyBulkMutation(),
});

// Use `wrapped` everywhere you'd use `container`; the adapter is a
// transparent Proxy.
await wrapped.fs.writeFile('/package.json', JSON.stringify({ name: 'app' }));
const install = await wrapped.spawn('npm', ['install']);
await install.exit;
```

The host receives a `recovered` payload on connect — exposed via `onRecovered` in `StackblitzTeleportOptions` if you want to prime a fresh container:

```ts
new StackblitzTeleportClient({
  // ...
  onRecovered: async (rec) => {
    if (rec.snapshot) {
      const bytes = Uint8Array.from(atob(rec.snapshot.bytesB64), (c) => c.charCodeAt(0));
      const tree = JSON.parse(new TextDecoder().decode(bytes));
      await container.mount(tree);
    }
  },
});
```

## Public surface

| Export | Purpose |
|---|---|
| `instrumentStackblitz(container, sink, opts?)` | Wrap a `WebContainer`. Returns a Proxy that emits `KernelEvent`s on every mutation. |
| `exportStackblitzSnapshot(container, opts?)` | Walk the container FS and produce a `kernel-export-v1` snapshot ready for the server. |
| `StackblitzTeleportClient` | Implements `KernelEventSink`. Manages the WS connection, batching, reconnect, periodic snapshots. |
| `NULL_SINK` | No-op sink for disabled-teleport builds. |
| `SbWebContainer`, `SbFs`, `SbProcess` | Structural types — match against `@webcontainer/api`'s `WebContainer` at the call site. |

## Wire-format compatibility

Events emitted by this adapter and snapshots cut from a StackBlitz container are byte-compatible with the existing server. The server's `MirrorVfs.applySnapshot` consumes the same `kernel-export-v1` tree that our own kernel's `export()` produces. No server-side changes are needed.

The protocol version is locked at `1`; bumping it means coordinating server + every adapter together.

## Tests

```bash
npm install
npm test            # 15 tests, ~250ms
npm run demo:browser # serve a live page that boots @webcontainer/api in Chrome
```

15 tests:
- **Unit (7):** event emission for each fs op, emit-then-mutate ordering, spawn + exit lifecycle, port events, NULL_SINK passthrough.
- **Snapshot (4):** snapshot round-trip through the server's `MirrorVfs`, skip-paths, symlink encoding, empty-container case.
- **Integration (2):** end-to-end via `SessionStore` + `MirrorVfs`, no transport mocks.
- **Real-WS e2e (2):** spins up the actual `@dyspel/teleport-server` on a free port, connects a `StackblitzTeleportClient` over a real `ws://` WebSocket, drives mutations + a snapshot, verifies state via the server's HTTP API. Also exercises reconnect+re-prime so the second session preserves prior files.

### Browser demo

`npm run demo:browser -- --ui-port 9787 --teleport-port 9788` launches:
- the real `@dyspel/teleport-server` on `:9788`,
- an HTTP server on `:9787` that serves an HTML page with the correct COOP/COEP headers and a same-origin reverse proxy for `/v1/*` (HTTP + WebSocket) into the teleport-server.

The demo page has two roles, selectable via `?role=client` (default) or `?role=mirror`:

- **`role=client`** — boots StackBlitz's `@webcontainer/api`, instruments it, streams events to the teleport-server. UI lets you load `~/Desktop/Templates/redswan-project` into the container, run `npm install`, and `npm run dev` — its own Vite serves a live preview in an embedded iframe.
- **`role=mirror`** — boots **`@dyspel/webcontainer`** (our open-source Rust-WASM kernel), hydrates its VFS from the server's HTTP file API, then subscribes to live `subscribe.events` and applies each one to its own container via `fs.*` calls. Demonstrates **cross-stack file replay**: a file written through StackBlitz on the client tab appears byte-identical in our own kernel's VFS on the mirror tab within ~1s.

Open both URLs in two windows on the same `?session=<id>`. Drive mutations in the client; the mirror tracks them live.

Manual verification done on 2026-05-17 in Chrome:
- StackBlitz client wrote 4 files + 3 dirs + spawned `npm --version` (exitCode=0) → server reflected all, snapshot acked at `seq=10`, reconnect picked up state without re-sending.
- Loaded `redswan-project` template (38 files, 141 KB) into both client and mirror — both contained byte-equal trees.
- Edited `/src/App.jsx` and added `/edit-probe.txt` on the client — both propagated to the mirror with matching bytes.
- Cross-stack: opened mirror with `@dyspel/webcontainer` instead of `@webcontainer/api`. Wrote `/src/MARKER-FROM-STACKBLITZ.md` on the StackBlitz client; the mirror's `_WebContainer` instance (our Rust-WASM kernel) read it back byte-equal within seconds.

#### Known limit: dev-server preview iframe with the cross-stack mirror

Running `npm install` + `npm run dev` inside `@dyspel/webcontainer` (the mirror tab) currently exposes several gaps in the kernel's runtime npm/esbuild story that prevent Vite from fully booting in that environment: Vite's modern package-exports + Node imports maps (`#module-sync-enabled`, `vite/internal`) aren't resolved by the kernel's bundled esbuild-wasm. These are real `@dyspel/webcontainer` kernel issues, unrelated to this adapter — fixing them is a separate effort on the kernel side. **File sync, however, is byte-equal across stacks; that is the property this adapter proves.**

For a working two-preview demo today, set the mirror role to use `@webcontainer/api` (StackBlitz) on both sides — see `demo-browser/app.ts` and swap `loadDyspelWebContainer()` back to the StackBlitz import. The synced-Vite-previews flow works end-to-end with StackBlitz on both sides.

## Caveats

1. **Path-rooting differs by kernel.** StackBlitz's `WebContainer` treats `/foo.txt` as workdir-relative — files end up under its opaque `/home/<hash>`, and `spawn(...)` cd's there transparently. Other implementations (including our own `@dyspel/webcontainer` with `workdir = /home/project`) make `/` the actual root, so a `fs.writeFile('/package.json')` plus a `spawn('npm', ['install'])` ends up looking in the wrong place. **If you're priming a non-StackBlitz container from this server's snapshot, rebase paths under the destination's `workdir` before writing.** A future protocol revision should record the source `workdir` in `SnapshotMeta` so adapters can do this without per-side knowledge.
2. **No process/port pid fidelity.** Pids are synthesized via a counter and not stable across reconnects. Port events arrive with `pid: 0` because StackBlitz doesn't attribute them.
2. **Heartbeat.** The adapter relies on the server's WS heartbeat (`/v1/sessions/:id/stream`). No explicit client-side ping yet.
3. **Snapshot cost.** `exportStackblitzSnapshot` walks the full FS each time. For large projects, throttle via `snapshotEveryEvents` + `snapshotIdleMs` and rely on `skipPaths` to elide `node_modules`.
4. **Reconnect drops sent-but-unacked events.** Same v0 limitation as the kernel client — fix is on the protocol roadmap (sent-buffer until ack).
