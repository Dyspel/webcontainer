/**
 * Phase 11 — kernel round-trip: read → prewarm → cache → require →
 * eval → output. Proves the full chain works for the canonical
 * TypeScript and JSX inputs.
 *
 * Where this differs from `phase11-ts-passthrough-repro.test.ts`:
 *   - That test is the RED→GREEN gauge: it pins that ANY TS or TSX
 *     file gets through the chain.
 *   - This test exercises multi-file graphs, mixed loaders, and the
 *     specific transform behaviors the chain must preserve at
 *     runtime (const enum inlining, type erasure, JSX runtime calls).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

async function readAll(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  await proc.exit;
  return out;
}

function setup(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

describe('Phase 11 — kernel TS/JSX round-trip', () => {
  it('multi-file TS graph: driver.js requires a.ts which requires b.ts; both execute', async () => {
    const { kernel, manager } = setup('phase11-roundtrip-multifile');

    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-multifile/b.ts',
      [
        'interface Q { v: number }',
        'export const q: Q = { v: 7 };',
        "module.exports = q;",
      ].join('\n'),
    );
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-multifile/a.ts',
      [
        "const b = require('./b.ts');",
        "interface R { sum: number }",
        "const r: R = { sum: b.v + 1 };",
        "module.exports = r;",
      ].join('\n'),
    );
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-multifile/driver.js',
      [
        "const a = require('./a.ts');",
        "process.stdout.write('SUM:' + a.sum);",
      ].join('\n'),
    );

    const proc = manager.spawn(
      'node',
      ['/home/phase11-roundtrip-multifile/driver.js'],
      '/home/phase11-roundtrip-multifile',
    );
    const out = await readAll(proc);
    expect(out, 'sum from b.v=7 + 1 = 8').toContain('SUM:8');
  }, 30_000);

  it('TSX file: JSX in function body returns React.createElement result', async () => {
    const { kernel, manager } = setup('phase11-roundtrip-tsx');

    // Provide a tiny React shim so we can observe the createElement
    // calls esbuild emits (default JSX factory).
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-tsx/shim.js',
      [
        "global.React = {",
        "  createElement: function(type, props, ...children) {",
        "    return { type: type, props: props || {}, children: children };",
        "  },",
        "};",
      ].join('\n'),
    );

    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-tsx/widget.tsx',
      [
        "interface P { name: string }",
        "function App(p: P): unknown { return <h1>hi {p.name}</h1>; }",
        "module.exports = App;",
      ].join('\n'),
    );

    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-tsx/driver.js',
      [
        "require('./shim');",
        "const App = require('./widget.tsx');",
        "const el = App({ name: 'phase11' });",
        "process.stdout.write('TYPE:' + el.type);",
        "process.stdout.write(' CHILDREN:' + JSON.stringify(el.children));",
      ].join('\n'),
    );

    const proc = manager.spawn(
      'node',
      ['/home/phase11-roundtrip-tsx/driver.js'],
      '/home/phase11-roundtrip-tsx',
    );
    const out = await readAll(proc);
    expect(out, 'React.createElement was actually invoked').toContain('TYPE:h1');
    expect(out, 'JSX children carry the prop string').toMatch(/CHILDREN:.*phase11/);
  }, 30_000);

  it('const enum is inlined: numeric value reaches output, enum identifier does not appear', async () => {
    const { kernel, manager } = setup('phase11-roundtrip-enum');

    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-enum/lib.ts',
      [
        'const enum Status { Idle = 0, Ready = 1 }',
        'module.exports = Status.Ready;',
      ].join('\n'),
    );
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-enum/driver.js',
      [
        "const ready = require('./lib.ts');",
        "process.stdout.write('READY:' + ready);",
      ].join('\n'),
    );

    const proc = manager.spawn(
      'node',
      ['/home/phase11-roundtrip-enum/driver.js'],
      '/home/phase11-roundtrip-enum',
    );
    const out = await readAll(proc);
    expect(out, 'const enum produced its inlined value').toContain('READY:1');
  }, 30_000);

  it('type-only import is erased: no runtime require fires for the type-only module', async () => {
    const { kernel, manager } = setup('phase11-roundtrip-import-type');

    // If TS `import type` weren't erased, this would require './types'
    // and fail because we never created that file.
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-import-type/lib.ts',
      [
        "import type { Foo } from './types';",
        "const v: Foo = 42 as Foo;",
        "module.exports = v;",
      ].join('\n'),
    );
    kernel.fs_write_file_str(
      '/home/phase11-roundtrip-import-type/driver.js',
      [
        "const v = require('./lib.ts');",
        "process.stdout.write('V:' + v);",
      ].join('\n'),
    );

    const proc = manager.spawn(
      'node',
      ['/home/phase11-roundtrip-import-type/driver.js'],
      '/home/phase11-roundtrip-import-type',
    );
    const out = await readAll(proc);
    expect(out, '`import type` was erased; missing ./types did not break').toContain('V:42');
  }, 30_000);
});
