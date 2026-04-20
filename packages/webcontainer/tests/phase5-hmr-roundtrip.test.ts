/**
 * Phase 5 end-to-end: full HMR round trip.
 *
 * Proves the three plumbing bits work together:
 *   Phase 4 — `http.Server.on('upgrade', …)` + bridge.dispatchUpgrade
 *             gives the test a peer into the dev server.
 *   Phase 5 — process._wcInvalidate (implicit — the notify side).
 *   Phase 7 — the cross-runtime fs.watch bridge means a write from
 *             a separate `node -e` spawn fires the dev server's
 *             chokidar-equivalent.
 *
 * Flow:
 *   1. Runtime A starts an http server, listens for `upgrade`, holds
 *      onto every peer, and fs.watches a source dir. On `change`
 *      it sends an invalidation message to every peer.
 *   2. Test dispatchUpgrade's on the server's port to get a client
 *      peer.
 *   3. Runtime B writes a file under the watched dir.
 *   4. Runtime A's watcher fires, runtime A tells every peer, the
 *      client peer's onMessage callback receives the invalidation.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { getNetworkBridge } from '../worker/builtins/http.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'phase5hmr'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('Phase 5 — HMR round trip across runtimes', () => {
  it('fs change in runtime B reaches a dispatchUpgrade peer via runtime A', async () => {
    const dir = `${kernel.workdir}/src`;
    kernel.fs_mkdir(dir, true);
    kernel.fs_write_file_str(`${dir}/App.js`, 'export default 1;');

    // Runtime A: miniature dev server — http.Server with an upgrade
    // handler, fs.watch on the source dir, on-change broadcast.
    const serverScript = `
const http = require('http');
const fs = require('fs');

const peers = new Set();
const server = http.createServer((_req, res) => {
  res.writeHead(200);
  res.end('ok');
});
server.on('upgrade', (_req, socket) => {
  // socket.peer is the simple bridge peer (send/onMessage/onClose).
  // The full Socket adapter is there too for ws-library usage, but
  // this dev-server-style handler just needs the simple interface.
  const peer = socket.peer;
  peers.add(peer);
  peer.onClose(() => peers.delete(peer));
});
server.listen(3333);

const watcher = fs.watch('${dir}', { recursive: true });
watcher.on('change', (_eventType, filename) => {
  const msg = JSON.stringify({ type: 'update', file: filename });
  for (const p of peers) {
    try { p.send(msg); } catch {}
  }
});

// Stay alive for 6s so the test has time to connect + trigger.
setTimeout(() => { watcher.close(); server.close(); process.exit(0); }, 6000);
`;
    const server = manager.spawn('node', ['-e', serverScript], kernel.workdir);

    // Wait until the bridge sees a listener on 3333.
    const bridge = getNetworkBridge();
    for (let i = 0; i < 30 && !bridge.has(3333); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(bridge.has(3333)).toBe(true);

    // Connect as a ws-upgrade client.
    const client = bridge.dispatchUpgrade({
      id: 1,
      method: 'GET',
      url: '/',
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
      port: 3333,
    });
    expect(client).not.toBeNull();
    if (!client) return;
    const received: string[] = [];
    client.onMessage((d) => {
      received.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
    });

    // Let the upgrade handler register the peer.
    await new Promise((r) => setTimeout(r, 100));

    // Runtime B: mutate the watched file through fs.writeFileSync so
    // the cross-runtime fs.watch bridge fan-in triggers runtime A's
    // watcher.
    const writer = manager.spawn(
      'node',
      ['-e', `require('fs').writeFileSync('${dir}/App.js', 'export default 2;');`],
      kernel.workdir
    );
    await writer.exit;

    // Wait for the HMR message to round-trip. Bridge send is
    // synchronous on the peer, but the chain server→broadcast→
    // client.onMessage goes through at least two microtasks + one
    // setTimeout in notifyWatchers — 200 ms is plenty.
    for (let i = 0; i < 20 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(received.length, `no HMR message arrived; received=${JSON.stringify(received)}`).toBeGreaterThan(0);
    expect(received[0]).toContain('App.js');
    expect(received[0]).toContain('update');

    // Let the server script exit cleanly
    await server.exit;
  }, 20_000);
});
