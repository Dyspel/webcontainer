/**
 * Regression tests for `require('ws')` — the npm WebSocket library
 * that Vite, Next, SvelteKit, and most frameworks use for HMR.
 *
 * The previous stub (in esbuild-stub.ts) returned an empty
 * `{ Server: class {} }` which silently broke HMR: Vite would
 * construct a Server that never bound, never emitted 'connection',
 * and never forwarded frames. Ticker passed boot (ready banner
 * printed) but the HMR channel was dead on arrival.
 *
 * These tests assert the ws-builtin Vite actually uses: construct a
 * WebSocketServer attached to an http.Server, round-trip a message
 * from a browser-side dispatchUpgrade peer.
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

async function loadRealKernel(workdir = 'wsmod'): Promise<KernelWasm> {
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

describe("require('ws')", () => {
  it('WebSocketServer({ server }) emits connection on upgrade', async () => {
    const serverScript = `
const http = require('http');
const { WebSocketServer } = require('ws');
const server = http.createServer((_req, res) => { res.end('ok'); });
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.on('message', (data) => {
    const text = typeof data === 'string' ? data : data.toString();
    ws.send('echo:' + text);
  });
  ws.send('welcome');
});
server.listen(3401);
setTimeout(() => { wss.close(); server.close(); process.exit(0); }, 3000);
`;
    const proc = manager.spawn('node', ['-e', serverScript], kernel.workdir);
    const bridge = getNetworkBridge();
    for (let i = 0; i < 30 && !bridge.has(3401); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(bridge.has(3401)).toBe(true);

    const client = bridge.dispatchUpgrade({
      id: 1,
      method: 'GET',
      url: '/',
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
      port: 3401,
    });
    expect(client).not.toBeNull();
    if (!client) return;

    const received: string[] = [];
    client.onMessage((d) => {
      received.push(typeof d === 'string' ? d : new TextDecoder().decode(d));
    });

    // Wait for welcome
    for (let i = 0; i < 20 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(received).toContain('welcome');

    client.send('ping');
    for (let i = 0; i < 20 && received.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(received).toContain('echo:ping');

    await proc.exit;
  }, 10_000);

  it('exports both WebSocket and WebSocketServer', async () => {
    const script = `
const ws = require('ws');
process.stdout.write(JSON.stringify({
  hasWSServer: typeof ws.WebSocketServer,
  hasServer: typeof ws.Server,
  hasWebSocket: typeof ws.WebSocket,
  isDefaultWS: ws.default === ws.WebSocket,
  // As in the ws package: the module is the WebSocket class itself.
  moduleIsClass: typeof ws === 'function' && ws === ws.WebSocket,
  newWorks: (() => { try { const c = new ws('ws://localhost:1/'); c.on('error', () => {}); return true; } catch (e) { return e.message; } })(),
}));
`;
    const proc = manager.spawn('node', ['-e', script], kernel.workdir);
    const reader = proc.output.getReader();
    let out = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out += value;
    }
    reader.releaseLock();
    await proc.exit;
    const parsed = JSON.parse(out);
    expect(parsed.hasWSServer).toBe('function');
    expect(parsed.hasServer).toBe('function');
    expect(parsed.hasWebSocket).toBe('function');
    expect(parsed.moduleIsClass).toBe(true);
    expect(parsed.newWorks).toBe(true);
  }, 10_000);
});
