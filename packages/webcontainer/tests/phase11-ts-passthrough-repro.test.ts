/**
 * Phase 11 — RED test pinning the current gap.
 *
 * `worker/builtins/esbuild-stub.ts:281` documents the current
 * pass-through behavior; `worker/node-runtime.ts:1315` evalModule
 * runs source as JS without any TS/JSX preprocessing. The kernel
 * cannot evaluate a .ts file containing TypeScript-only syntax.
 *
 * This test asserts:
 *   1. The kernel reads the .ts file source as-is (no auto-strip).
 *   2. Evaluation fails with a SyntaxError when TS syntax (interface
 *      declaration / type annotations) is encountered, NOT because
 *      esbuild-wasm is missing — because the bytes reach V8 unchanged.
 *
 * Clause 1 of the Phase 11 /goal: commit this RED before fixing.
 * Once clauses 2/3 land (sync→async esbuild-wasm cache + evalModule
 * wiring), the test's red-path assertion flips: the file evaluates
 * cleanly because TS got stripped before V8 saw it. At that point
 * this file becomes a regression guard against re-introducing the
 * pass-through gap.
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

function setupRuntime(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

describe('Phase 11 — current .ts/.tsx pass-through gap (RED)', () => {
  // GREEN-WHEN-LANDED: once Phase 11 wires esbuild-wasm into the
  // evalModule path, this test inverts to assert successful evaluation.
  // For now it pins the BROKEN behavior so the gap can't be claimed
  // closed without test evidence.
  it('require("./foo.ts") with TS interface declaration fails to parse — bytes reach V8 unchanged', async () => {
    const { kernel, manager } = setupRuntime('phase11-ts-passthrough');

    // Pure TS syntax. `interface` is the canonical no-runtime-emit
    // construct — TypeScript erases it; vanilla V8 throws on it.
    kernel.fs_write_file_str(
      '/home/phase11-ts-passthrough/lib.ts',
      [
        "interface Greeter { name: string }",
        "const g: Greeter = { name: 'world' };",
        "module.exports = function greet() { return 'hello ' + g.name; };",
      ].join('\n'),
    );

    // Driver: require the .ts file. Today this throws because V8
    // sees `interface Greeter { name: string }` and dies on the
    // colon / brace. After Phase 11 it should succeed and emit
    // "hello world".
    kernel.fs_write_file_str(
      '/home/phase11-ts-passthrough/driver.js',
      [
        "try {",
        "  const greet = require('./lib.ts');",
        "  process.stdout.write('OK:' + greet());",
        "} catch (e) {",
        "  process.stdout.write('ERR:' + (e && e.message ? e.message : String(e)));",
        "}",
      ].join('\n'),
    );

    const proc = manager.spawn('node', ['/home/phase11-ts-passthrough/driver.js'], '/home/phase11-ts-passthrough');
    const out = await readAll(proc);

    // FLIPPED 2026-05-26 by clause 3 of the Phase 11 /goal.
    // Before: V8 SyntaxError because TS bytes reached V8 unchanged.
    // Now:    kernel's require() consults __wc_esbuild_sync.lookup()
    //         on .ts extension; cold cache → throws [wc:phase11]
    //         with an actionable "pre-warm via …" message.
    // The .ts file STILL doesn't execute — clause 4 (real wasm
    // pre-warm pipeline) will close that — but the gap is now
    // surfaced with a clear signal, not a confusing V8 error.
    expect(out, 'kernel surfaces the gap with a phase-11 marker').toMatch(/ERR:/);
    expect(out, 'cache-miss error names the loader and the file').toMatch(
      /\[wc:phase11\] No esbuild transform cached.*loader=ts\b/
    );
    expect(out, 'error tells the caller how to pre-warm').toMatch(
      /prewarm|esbuild\.transform/
    );
  }, 15_000);

  it('a .tsx file with JSX in a function body also fails to parse — JSX never reaches a transformer', async () => {
    const { kernel, manager } = setupRuntime('phase11-tsx-passthrough');

    kernel.fs_write_file_str(
      '/home/phase11-tsx-passthrough/widget.tsx',
      [
        "const React = { createElement: function(_t, _p, ...c) { return c.join(''); } };",
        "function App() { return <h1>hi</h1>; }",
        "module.exports = App;",
      ].join('\n'),
    );

    kernel.fs_write_file_str(
      '/home/phase11-tsx-passthrough/driver.js',
      [
        "try {",
        "  const App = require('./widget.tsx');",
        "  process.stdout.write('OK:' + App());",
        "} catch (e) {",
        "  process.stdout.write('ERR:' + (e && e.message ? e.message : String(e)));",
        "}",
      ].join('\n'),
    );

    const proc = manager.spawn('node', ['/home/phase11-tsx-passthrough/driver.js'], '/home/phase11-tsx-passthrough');
    const out = await readAll(proc);

    // FLIPPED 2026-05-26 by clause 3. See the .ts case above for
    // the rationale; .tsx surfaces the same cache-miss signal.
    expect(out, 'kernel surfaces the gap with a phase-11 marker').toMatch(/ERR:/);
    expect(out, 'cache-miss error names the tsx loader').toMatch(
      /\[wc:phase11\] No esbuild transform cached.*loader=tsx\b/
    );
  }, 15_000);
});
