/**
 * fs.createReadStream contract holes. Real Node's ReadStream emits
 * `open`/`ready` before the first `data` event and exposes
 * `path`/`pending`/`bytesRead` so consumers can probe state.
 *
 * Who cares:
 *   - serve-static + koa-send wait for `ready` (or `open`) before
 *     piping the file to the response. With no event, they hang.
 *   - express's `res.sendFile` checks `stream.pending` to decide
 *     between fast-fail vs queue-and-wait.
 *   - mime-type sniffers read `stream.path` to pick the Content-Type.
 *
 * Without these, every framework that streams static files (Vite serves
 * /public/*, Next ships big bundles, Astro emits .png) silently stalls
 * or sends without a Content-Type.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = new URL(import.meta.url).pathname;
const __dirname = join(__filename, '..');

async function loadRealKernel(): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath) as any;
  await wasmModule.default(mod);
  return new wasmModule.Kernel('fs-stream-test') as KernelWasm;
}

const haveKernel = (() => {
  try {
    readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!haveKernel)('fs.createReadStream event contract', () => {
  it('emits open and ready before data, exposes path/bytesRead', async () => {
    const kernel = await loadRealKernel();
    const manager = new WorkerManager(kernel);
    const home = mkdtempSync(join(tmpdir(), 'fs-stream-'));
    const filename = join(home, 'data.txt');
    writeFileSync(filename, 'hello, world');

    // Mount file into VFS at /work/data.txt
    const bytes = readFileSync(filename);
    kernel.fs_mkdir('/work', true);
    kernel.fs_write_file('/work/data.txt', new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));

    const probe = `
      const fs = require('fs');
      const s = fs.createReadStream('/work/data.txt');
      const events = [];
      s.on('open', (fd) => events.push({ type: 'open', fd }));
      s.on('ready', () => events.push({ type: 'ready' }));
      s.on('data', (chunk) => events.push({ type: 'data', size: chunk.length }));
      s.on('end', () => {
        console.log(JSON.stringify({
          events: events.map(e => e.type),
          firstIsOpenOrReady: events[0] && (events[0].type === 'open' || events[0].type === 'ready'),
          dataBeforeOpen: events.some((e, i) => e.type === 'data' && !events.slice(0, i).some(p => p.type === 'open' || p.type === 'ready')),
          path: s.path,
          bytesRead: s.bytesRead,
        }));
      });
    `;
    const proc = manager.spawn('node', ['-e', probe], '/');
    let output = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) output += value;
    }
    const lastLine = output.trim().split('\n').filter(l => l.startsWith('{')).pop() ?? '{}';
    const result = JSON.parse(lastLine);
    expect(result.events).toContain('data');
    expect(result.dataBeforeOpen).toBe(false);
    expect(result.path).toBe('/work/data.txt');
    expect(result.bytesRead).toBeGreaterThan(0);
  }, 30_000);
});
