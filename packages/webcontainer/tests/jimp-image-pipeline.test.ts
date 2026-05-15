/**
 * Real image-processing pipeline inside a spawned guest process.
 *
 * `sharp` (libvips bindings) and `canvas` (Cairo) can't load in
 * a browser-side runtime. The PARITY-EVIDENCE.md "native-module
 * aliases" row points users at WASM/JS alternatives — but the
 * documented honest path for image processing in WebContainer is
 * `jimp`, a pure-JS image library that DOES boot here.
 *
 * This test proves the full pipeline works:
 *   1. Spawn a guest node process inside the container.
 *   2. Construct a 50×50 red square as a Jimp image.
 *   3. Resize to 25×25.
 *   4. Encode as PNG.
 *   5. Print PNG byte length + 4-byte magic.
 *
 * Asserts the output shows the standard PNG magic header
 * (89 50 4E 47) and a non-trivial byte count — i.e., the image
 * pipeline really executed, not just `require('jimp') !== null`.
 *
 * Skips gracefully if the host doesn't have a jimp fixture; the
 * mega-matrix already pins jimp's `require()` works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, statSync, lstatSync, readlinkSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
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

const FIXTURE = '/tmp/top100-fixtures/jimp';

function walkMount(kernel: KernelWasm, src: string, destBase: string): void {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: src, rel: '' }];
  while (stack.length) {
    const { abs, rel } = stack.pop()!;
    for (const entry of readdirSync(abs)) {
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const destAbs = `${destBase}/${childRel}`;
      const lst = lstatSync(childAbs);
      if (lst.isSymbolicLink()) {
        try {
          kernel.fs_symlink(readlinkSync(childAbs), destAbs);
        } catch {
          try {
            const st = statSync(childAbs);
            if (st.isFile()) kernel.fs_write_file(destAbs, new Uint8Array(readFileSync(childAbs)));
          } catch { /* ignore */ }
        }
        continue;
      }
      if (lst.isDirectory()) {
        kernel.fs_mkdir(destAbs, true);
        stack.push({ abs: childAbs, rel: childRel });
      } else if (lst.isFile()) {
        const buf = readFileSync(childAbs);
        kernel.fs_write_file(destAbs, new Uint8Array(buf));
      }
    }
  }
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

const HAVE_FIXTURE = existsSync(FIXTURE);

let kernel: KernelWasm;
let manager: WorkerManager;
let proc: ContainerProcess | null = null;

beforeAll(async () => {
  if (!HAVE_FIXTURE) return;
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
  walkMount(kernel, FIXTURE, kernel.workdir);
});

afterAll(() => {
  if (proc) { try { proc.kill(); } catch { /* dead */ } }
});

describe('jimp pure-JS image pipeline (real resize + PNG encode)', () => {
  (HAVE_FIXTURE ? it : it.skip)('builds 50×50 → resizes 25×25 → encodes PNG with valid magic header', async () => {
    const wd = kernel.workdir;
    kernel.fs_write_file_str(`${wd}/imgpipe.js`, `
(async () => {
  const j = require('jimp');
  const Jimp = j.Jimp || j.default || j;
  // Solid red 50×50.
  const im = new Jimp({ width: 50, height: 50, color: 0xff0000ff });
  // Resize half — proves the bitmap operations work.
  im.resize({ w: 25, h: 25 });
  const buf = await im.getBuffer('image/png');
  const magic = Array.from(buf.slice(0, 4)).map((b) => b.toString(16).padStart(2, '0')).join('');
  process.stdout.write('PNG-LEN=' + buf.length + ' MAGIC=' + magic + ' DIMS=' + im.bitmap.width + 'x' + im.bitmap.height + '\\n');
})().catch((e) => { process.stderr.write('ERR ' + (e && e.stack || e.message || e) + '\\n'); process.exit(1); });
`);

    proc = manager.spawn('node', [`${wd}/imgpipe.js`], wd);
    const out = collect(proc);
    const exitCode = await new Promise<number>((res) => {
      const t = setTimeout(() => res(-1), 30_000);
      proc!.exit.then((code) => { clearTimeout(t); res(code); });
    });

    const text = out.get();
    expect(exitCode, `pipeline exited with ${exitCode}; output:\n${text.slice(-1500)}`).toBe(0);
    // Standard PNG magic: 89 50 4E 47
    expect(text).toMatch(/MAGIC=89504e47/);
    // Resized to 25×25.
    expect(text).toMatch(/DIMS=25x25/);
    // PNG byte count: solid color resized 25×25 should be small (< 1 KB) but non-zero.
    const lenMatch = text.match(/PNG-LEN=(\d+)/);
    expect(lenMatch).toBeTruthy();
    const len = Number(lenMatch![1]);
    expect(len, `PNG byte count: ${len}`).toBeGreaterThan(40);    // PNG has ≥ 40 bytes of header+chunks even for trivial
    expect(len).toBeLessThan(10_000);                              // sanity ceiling for 25×25 solid
  }, 60_000);
});
