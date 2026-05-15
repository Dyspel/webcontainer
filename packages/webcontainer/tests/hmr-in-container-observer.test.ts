/**
 * In-container HMR observer pattern.
 *
 * This is the test that the WS client-mode commit
 * (`worker/builtins/ws.ts`) was meant to unblock: a guest process
 * inside the container does
 *
 *   const WebSocket = require('ws');
 *   const ws = new WebSocket.WebSocket('ws://127.0.0.1:5173/', 'vite-hmr');
 *   ws.on('message', (data) => process.stdout.write(data.toString() + '\n'));
 *
 * and observes broadcasts from the in-container WebSocketServer that
 * Vite (or any framework with HMR) registers for that port. Without
 * client-mode WebSocket the observer can't even open the connection.
 *
 * We don't boot real Vite here — that's covered by `vite-in-wc-vanilla
 * .test.ts` (opt-in WC_VITE_E2E=1). What this test pins is the
 * UNIT-LEVEL contract: client-mode WebSocket inside a spawned guest
 * process can subscribe to the same in-container WSS endpoint that
 * Vite uses, and frames broadcast there reach the observer. Real-Vite
 * HMR works iff this contract holds AND Vite emits the update
 * frames — which `vite-in-wc-vanilla.test.ts` already proved Vite
 * does once it boots.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import { getNetworkBridge } from '../worker/builtins/http.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import type { ContainerProcess } from '../src/process.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'project'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const module = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(module);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

function collect(proc: ContainerProcess): { get: () => string } {
  const chunks: string[] = [];
  const reader = proc.output.getReader();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
    } catch { /* released */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  })();
  return { get: () => chunks.join('') };
}

function waitFor(getOutput: () => string, pattern: RegExp, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      const o = getOutput();
      if (pattern.test(o)) {
        clearInterval(iv);
        resolve(o);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv);
        reject(new Error(`timeout waiting for ${pattern}; tail:\n${o.slice(-1500)}`));
      }
    }, 50);
  });
}

let kernel: KernelWasm;
let manager: WorkerManager;
let serverProc: ContainerProcess | null = null;
let observerProc: ContainerProcess | null = null;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

afterAll(() => {
  if (serverProc) { try { serverProc.kill(); } catch { /* dead */ } }
  if (observerProc) { try { observerProc.kill(); } catch { /* dead */ } }
});

describe('HMR observer pattern (in-container WS client → in-container WSS broadcast)', () => {
  it('observer process subscribes via ws://, receives broadcast frames', async () => {
    const wd = kernel.workdir;

    /* Server script: opens an http server + WSS on a fixed port,
     * broadcasts an 'update' frame every 200 ms. Mirrors what Vite
     * does internally (Vite uses ws @ same port as the http server). */
    kernel.fs_write_file_str(`${wd}/hmr-server.js`, `
const http = require('http');
const ws = require('ws');
const server = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });
server.listen(5188, '127.0.0.1', () => { process.stdout.write('hmr-server listening\\n'); });
const wss = new ws.WebSocketServer({ server });
wss.on('connection', (sock) => {
  process.stdout.write('hmr-server: connection opened\\n');
  let n = 0;
  const iv = setInterval(() => {
    if (sock.readyState !== 1) { clearInterval(iv); process.stdout.write('hmr-server: stop (closed)\\n'); return; }
    n++;
    try {
      sock.send(JSON.stringify({ type: 'update', updates: [{ id: 'lib.js', n: n }] }));
      process.stdout.write('hmr-server: sent n=' + n + '\\n');
    } catch (e) { process.stdout.write('hmr-server: send err ' + (e && e.message) + '\\n'); }
    if (n >= 5) { clearInterval(iv); process.stdout.write('hmr-server: stop (n=5)\\n'); }
  }, 200);
  sock.on('close', () => clearInterval(iv));
});
`);

    /* Observer script: connects via the new client-mode WebSocket,
     * prints each received frame on its own line. NO heartbeat — the
     * runtime's HandleTracker must pin the spawned process alive for
     * as long as the WebSocket is open. This is the test that proves
     * the pin works. */
    kernel.fs_write_file_str(`${wd}/hmr-observer.js`, `
const ws = require('ws');
const sock = new ws.WebSocket('ws://127.0.0.1:5188/', 'vite-hmr');
sock.on('open', () => { process.stdout.write('observer: open\\n'); });
sock.on('error', (e) => { process.stderr.write('observer: error ' + (e && e.code || e) + ' ' + (e && e.message || '') + '\\n'); });
sock.on('message', (data) => {
  const text = typeof data === 'string' ? data : data.toString();
  process.stdout.write('observer: msg ' + text + '\\n');
});
sock.on('close', () => process.stdout.write('observer: close\\n'));
`);

    serverProc = manager.spawn('node', [`${wd}/hmr-server.js`], wd);
    const serverOut = collect(serverProc);
    await waitFor(serverOut.get, /hmr-server listening/, 15_000);

    /* The bridge should have a port registered now. */
    const bridge = getNetworkBridge();
    const ports = bridge.ports();
    expect(ports, `bridge ports: ${JSON.stringify(ports)}`).toContain(5188);

    observerProc = manager.spawn('node', [`${wd}/hmr-observer.js`], wd);
    const obsOut = collect(observerProc);

    await waitFor(obsOut.get, /observer: open/, 5_000);
    /* Wait until observer sees frame n=2 (proves repeated broadcasts work). */
    await waitFor(obsOut.get, /"n":2/, 8_000);

    expect(obsOut.get()).toMatch(/observer: open/);
    expect(obsOut.get()).toMatch(/"type":"update"/);
    expect(obsOut.get()).toMatch(/"n":1/);
    expect(obsOut.get()).toMatch(/"n":2/);

    /* Server side also saw the connection open + sent multiple frames. */
    expect(serverOut.get()).toMatch(/hmr-server: connection opened/);
    expect(serverOut.get()).toMatch(/hmr-server: sent n=2/);
  }, 30_000);
});
