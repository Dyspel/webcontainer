/**
 * Regression lock: `process.getBuiltinModule(id)` (Node 22.3+).
 *
 * FOUND BY MEASUREMENT, NOT BY READING THE API SURFACE. The P6b require-floor
 * sweep over a bounded npm corpus left only three failures attributable to
 * this runtime; one was @mikro-orm/mongodb throwing "AsyncLocalStorage not
 * available". The async_hooks polyfill was present and correct the whole time.
 * @mikro-orm/core reaches it like this:
 *
 *     const mod = globalThis.process?.getBuiltinModule?.('node:async_hooks');
 *     if (!mod?.AsyncLocalStorage) throw new Error('AsyncLocalStorage not available');
 *
 * `getBuiltinModule` was missing, the optional call returned undefined, and
 * the package concluded the API did not exist. Packages reach for this route
 * precisely because bundlers cannot rewrite it, so the failure class is wider
 * than one ORM — and it is invisible to any table that asks only "do we export
 * AsyncLocalStorage?", because we did.
 *
 * These tests fail on the pre-fix path (getBuiltinModule undefined) and pass
 * now. They run in the default suite so the route cannot regress silently.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('regression-getbuiltinmodule');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

async function probe(body: string): Promise<Record<string, unknown>> {
  const code = [
    'const out = {};',
    '(async () => {',
    '  try { ' + body + ' } catch (e) { out.__err = String((e && e.message) || e); }',
    "  process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');",
    '})();',
  ].join('\n');
  const proc = manager.spawn('node', ['-e', code], cwd);
  const raw = await readAllOutput(proc);
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (!matches.length) throw new Error('no framed result; raw=' + raw.slice(0, 400));
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('process.getBuiltinModule — the route @mikro-orm uses', () => {
  it('exists as a function', async () => {
    const out = await probe("out.type = typeof process.getBuiltinModule;");
    expect(out.__err).toBeUndefined();
    expect(out.type).toBe('function');
  });

  it("resolves 'node:async_hooks' with a usable AsyncLocalStorage", async () => {
    const out = await probe([
      "var mod = globalThis.process && globalThis.process.getBuiltinModule",
      "  ? globalThis.process.getBuiltinModule('node:async_hooks') : undefined;",
      "out.hasMod = !!mod;",
      "out.hasALS = !!(mod && mod.AsyncLocalStorage);",
      // Not merely present — actually carries a value across a run().
      "if (out.hasALS) {",
      "  var als = new mod.AsyncLocalStorage();",
      "  out.carried = als.run('the-store', function () { return als.getStore(); });",
      "}",
    ].join('\n'));
    expect(out.__err).toBeUndefined();
    expect(out.hasMod).toBe(true);
    expect(out.hasALS).toBe(true);
    expect(out.carried).toBe('the-store');
  });

  it('accepts a bare id as well as the node: prefix', async () => {
    const out = await probe([
      "out.bare = !!process.getBuiltinModule('fs');",
      "out.prefixed = !!process.getBuiltinModule('node:fs');",
      "out.sameRegistryAsRequire = process.getBuiltinModule('node:path') === require('node:path');",
    ].join('\n'));
    expect(out.__err).toBeUndefined();
    expect(out.bare).toBe(true);
    expect(out.prefixed).toBe(true);
    // Must be the SAME object require() hands out, or the two registries have drifted.
    expect(out.sameRegistryAsRequire).toBe(true);
  });

  it('returns undefined for a non-builtin instead of throwing (Node semantics)', async () => {
    const out = await probe([
      "out.result = process.getBuiltinModule('definitely-not-a-builtin-xyz');",
      "out.threw = false;",
    ].join('\n'));
    expect(out.__err).toBeUndefined();
    expect(out.threw).toBe(false);
    expect(out.result).toBeUndefined();
  });

  it("a package using @mikro-orm's exact probe shape require()s clean", async () => {
    // Verbatim logic from @mikro-orm/core/utils/AsyncContext.js.
    const src = [
      'function getNodeAsyncContext() {',
      "  const mod = globalThis.process?.getBuiltinModule?.('node:async_hooks');",
      "  if (!mod?.AsyncLocalStorage) { throw new Error('AsyncLocalStorage not available'); }",
      '  return new mod.AsyncLocalStorage();',
      '}',
      'module.exports = { ctx: getNodeAsyncContext() };',
    ].join('\n');
    kernel.fs_mkdir(cwd + '/node_modules/als-probe-pkg', true);
    kernel.fs_write_file_str(
      cwd + '/node_modules/als-probe-pkg/package.json',
      JSON.stringify({ name: 'als-probe-pkg', version: '1.0.0', main: 'index.js' }),
    );
    kernel.fs_write_file_str(cwd + '/node_modules/als-probe-pkg/index.js', src);

    const out = await probe([
      "var m = require('als-probe-pkg');",
      'out.loaded = !!(m && m.ctx);',
      "out.isALS = !!(m && m.ctx && typeof m.ctx.run === 'function');",
    ].join('\n'));
    expect(out.__err).toBeUndefined();
    expect(out.loaded).toBe(true);
    expect(out.isALS).toBe(true);
  });
});
