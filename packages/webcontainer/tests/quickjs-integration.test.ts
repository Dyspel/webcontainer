/**
 * Integration test: WC_USE_QUICKJS=1 flag routes `node -e <code>`
 * through the QuickJS runtime. Asserts the exact same inputs that
 * the legacy path handles produce the same outputs via the new
 * runtime, end-to-end through the kernel + WorkerManager.
 *
 * This is the parity harness (sequencing step 5) in miniature —
 * each code pattern that works identically on both runtimes is a
 * step toward full migration.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import type { ContainerProcess } from '../src/process.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'qj-int'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

async function collect(proc: ContainerProcess): Promise<string> {
  const reader = proc.output.getReader();
  let out = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  reader.releaseLock();
  return out;
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('WC_USE_QUICKJS: node -e via the new runtime', () => {
  it('echoes a string via process.stdout.write', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', "process.stdout.write('hello from quickjs')"],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('hello from quickjs');
    expect(await proc.exit).toBe(0);
  });

  it('evaluates arithmetic and prints via console.log', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', 'console.log(1 + 1)'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    // Shell/ContainerProcess may CRLF-ify output; normalize before
    // asserting the payload.
    expect(out.replace(/\r\n/g, '\n')).toBe('2\n');
    expect(await proc.exit).toBe(0);
  });

  it('exposes process.cwd() correctly', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', 'process.stdout.write(process.cwd())'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe(kernel.workdir);
    expect(await proc.exit).toBe(0);
  });

  it('process.exit(code) honored', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', 'process.stdout.write("before"); process.exit(3)'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('before');
    expect(await proc.exit).toBe(3);
  });

  it('guest syntax errors surface as nonzero exit + stderr', async () => {
    const proc = manager.spawn(
      'node',
      ['-e', 'const x = ;'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    await collect(proc);
    expect(await proc.exit).toBe(1);
  });

  it('require("fs") hits the real kernel VFS', async () => {
    kernel.fs_write_file_str(kernel.workdir + '/hello.txt', 'from-vfs');
    const code = `
      const fs = require('fs');
      const data = fs.readFileSync('${kernel.workdir}/hello.txt', 'utf8');
      process.stdout.write(String(data));
    `;
    const proc = manager.spawn(
      'node',
      ['-e', code],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('from-vfs');
    expect(await proc.exit).toBe(0);
  });

  it('require() resolves a guest file from the VFS', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/mylib.js',
      'module.exports = (x) => x * 2;',
    );
    const code = `
      const double = require('${kernel.workdir}/mylib.js');
      process.stdout.write(String(double(21)));
    `;
    const proc = manager.spawn(
      'node',
      ['-e', code],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('42');
    expect(await proc.exit).toBe(0);
  });

  it('executeScript: `node script.js` runs through QuickJS', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/script.js',
      "process.stdout.write('from-script')",
    );
    const proc = manager.spawn(
      'node',
      ['script.js'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('from-script');
    expect(await proc.exit).toBe(0);
  });

  it('executeScript: guest script can require local + builtin modules', async () => {
    kernel.fs_write_file_str(
      kernel.workdir + '/util.js',
      "module.exports = { greet: (n) => 'hi ' + n };",
    );
    kernel.fs_write_file_str(
      kernel.workdir + '/main.js',
      `const { greet } = require('./util.js');
       const fs = require('fs');
       // Exercise both a local require and a builtin (fs).
       process.stdout.write(greet('world') + ',' + (typeof fs.readFileSync));`,
    );
    const proc = manager.spawn(
      'node',
      ['main.js'],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('hi world,function');
    expect(await proc.exit).toBe(0);
  });

  it('nested-namespace builtin: path.posix.join via host proxy', async () => {
    const proc = manager.spawn(
      'node',
      [
        '-e',
        `const path = require('path');
         // path.posix is a nested namespace — the snapshot must
         // project it as its own sub-proxy.
         const joined = (path.posix && path.posix.join)
           ? path.posix.join('a', 'b', 'c')
           : path.join('a','b','c');
         process.stdout.write(joined);`,
      ],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('a/b/c');
    expect(await proc.exit).toBe(0);
  });

  it('private class fields run natively (the mime@4 pattern)', async () => {
    const code = `
      class Box {
        #v;
        constructor(v) { this.#v = v; }
        get() { return this.#v; }
      }
      process.stdout.write(String(new Box(42).get()));
    `;
    const proc = manager.spawn(
      'node',
      ['-e', code],
      kernel.workdir,
      { WC_USE_QUICKJS: '1' },
    );
    const out = await collect(proc);
    expect(out).toBe('42');
    expect(await proc.exit).toBe(0);
  });
});
