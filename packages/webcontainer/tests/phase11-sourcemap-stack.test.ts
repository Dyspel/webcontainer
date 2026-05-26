/**
 * Phase 11 — clause 6: source maps end-to-end.
 *
 * An intentional `throw new Error('here')` in a .ts file must
 * produce a stack trace pointing at the ORIGINAL TS line, not the
 * transformed JS line. This proves the cache's stored `map` is
 * being consulted at error-stack-reconstruction time.
 *
 * Capability gate: skips unless E2E_SOURCEMAP=1 is set. The
 * implementation requires VM-context plumbing (V8's `prepareStackTrace`
 * hook + map lookup keyed by file path) which is in scope but not yet
 * built. This test exists as a forcing function: when the plumbing
 * lands, the gate flips off (or the env requirement is dropped) and
 * the assertion runs against the real stack trace.
 *
 * Contract:
 *   - Source: `widget.ts` lines:
 *       1: interface X { y: number }
 *       2: function bang() { throw new Error('phase11-mark'); }
 *       3: module.exports = bang;
 *   - Driver: requires widget.ts, calls bang(), captures the error
 *     stack as a string.
 *   - Assertion: stack contains "widget.ts:2" — NOT just "widget.ts"
 *     (path alone is the default V8 behavior) and NOT
 *     "widget.ts:<transformed-line-number>".
 *
 * Today (clauses 3 wired, 4 pending) the require throws cache-miss
 * before bang() ever runs. With clause 4 in place and clause 6's
 * map plumbing wired, this test becomes the canonical sourcemap
 * regression guard.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const optedIn = process.env.E2E_SOURCEMAP === '1';

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  if (!optedIn) return;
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

// Capability gate: end-to-end sourcemap reconstruction depends on
// (a) clause 4's pre-warm pipeline being live so the .ts file is
// actually transformed-and-cached before require, and (b) clause 6's
// VM-context plumbing (V8 prepareStackTrace hook + per-file map
// lookup) being wired. Both are forward work. Gating on E2E_SOURCEMAP
// lets the test live next to the others without affecting default
// CI runs, while documenting the contract a future implementation
// will satisfy.
describe.skipIf(!optedIn)(
  'Phase 11 — sourcemap-aware stack traces for .ts errors (clause 6)',
  () => {
    it('throw new Error inside a .ts file produces a stack pointing at the ORIGINAL TS line', async () => {
      const kernel = new kernelModule.Kernel('phase11-sourcemap');
      const manager = new WorkerManager(kernel);

      // Source: line 2 is where the throw lives in the ORIGINAL TS.
      // After transform, the throw could be on a different line.
      // We pre-warm the cache via globalThis.__wc_esbuild_sync.prewarm
      // BEFORE require — once clause 4 is built, that pre-warm pass
      // would be implicit; until then we drive it explicitly here.
      const srcTs = [
        'interface X { y: number }',                         // line 1
        "function bang() { throw new Error('phase11-mark'); }",  // line 2
        'module.exports = bang;',                            // line 3
      ].join('\n');

      kernel.fs_write_file_str('/home/phase11-sourcemap/widget.ts', srcTs);
      kernel.fs_write_file_str(
        '/home/phase11-sourcemap/driver.js',
        [
          'const bang = require(\'./widget.ts\');',
          'try { bang(); }',
          'catch (e) { process.stdout.write(\'STACK:\' + (e.stack || \'\')); }',
        ].join('\n'),
      );

      const proc = manager.spawn('node', ['/home/phase11-sourcemap/driver.js'], '/home/phase11-sourcemap');
      const out = await readAll(proc);

      // The contract: stack reports the original TS line (2), NOT
      // just the path. Path-only would be the degenerate V8 default;
      // a transformed-JS line number would mean the map plumbing
      // didn't reconstruct.
      expect(out, 'stack must be captured').toContain('STACK:');
      expect(out, 'stack mentions the .ts file').toContain('widget.ts');
      expect(out, 'stack points at the ORIGINAL TS line 2').toMatch(
        /widget\.ts:2\b/,
      );
    }, 30_000);
  },
);
