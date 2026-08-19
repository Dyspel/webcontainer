/**
 * P33b — the >8MB napi-rs wasi binding instantiates asynchronously.
 *
 * Pre-compiling the wasm (B9) got vite 8 past
 *   "WebAssembly.Compile is disallowed on the main thread"
 * only to land on its twin:
 *   "WebAssembly.Instance is disallowed on the main thread, if the buffer
 *    size is larger than 8MB. Use WebAssembly.instantiate, ..."
 *
 * The compile can be answered from a cache; the instantiate cannot, because
 * napi-rs builds `imports` inside the binding from its own closures. So the
 * binding is rewritten to use the async entry point and pre-loaded inside
 * the sweep's async window, leaving a populated module-cache entry for the
 * synchronous require that rolldown's napi loader performs later.
 *
 * These are string-transform tests over the real 1.2.5 source shape. They
 * exist to catch upstream drift: both replacements are anchored to exact
 * text, and a silent no-op would put the RangeError back with no other
 * signal. `applyPackagePatches` logs NO-MATCH for a patch whose file matched
 * but whose regex didn't bite — these assert the bite.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  applyPackagePatches,
  registerWasiAsyncEntry,
  isWasiAsyncEntry,
  clearWasiAsyncEntries,
} from '../worker/package-patches.js';

const ENTRY = '/home/project/node_modules/@rolldown/binding-wasm32-wasi/rolldown-binding.wasi.cjs';

/** The two lines the patch anchors to, verbatim from binding 1.2.5. */
const SOURCE = [
  '  ;({',
  '    instance: __napiInstance,',
  '    module: __wasiModule,',
  '    napiModule: __napiModule,',
  '  } = __emnapiInstantiateNapiModuleSync(__wasmFile, {',
  '    context: __emnapiContext,',
  '    reuseWorker: true,',
  '  }))',
  'module.exports = __napiModule.exports',
  'module.exports.minify = __napiModule.exports.minify',
].join('\n');

afterEach(() => clearWasiAsyncEntries());

describe('P33b: wasi async instantiate patch', () => {
  it('rewrites the sync instantiate and keeps module.exports identity', () => {
    registerWasiAsyncEntry(ENTRY);
    const out = applyPackagePatches(ENTRY, SOURCE);

    expect(out).toContain("await require('@napi-rs/wasm-runtime').instantiateNapiModule(__wasmFile, {");
    expect(out).not.toContain('__emnapiInstantiateNapiModuleSync(');

    // A reassignment would publish the real exports onto an object the
    // module cache does not hold — the cache captures module.exports when
    // the body returns, which for an async body is before the continuation.
    expect(out).toContain('Object.assign(module.exports, __napiModule.exports)');
    expect(out).not.toMatch(/^module\.exports = __napiModule\.exports$/m);

    // Property assignments after it are untouched.
    expect(out).toContain('module.exports.minify = __napiModule.exports.minify');
  });

  it('leaves unregistered bindings alone', () => {
    // @oxc-parser's binding is 1.5MB: it instantiates synchronously and is
    // loaded by a plain require, which would return before an async body
    // finished. The sweep registers only oversized entries.
    const small = '/home/project/node_modules/@oxc-parser/binding-wasm32-wasi/parser-binding.wasi.cjs';
    expect(isWasiAsyncEntry(small)).toBe(false);
    expect(applyPackagePatches(small, SOURCE)).toBe(SOURCE);
  });

  it('registration is what gates the patch, not the filename', () => {
    expect(applyPackagePatches(ENTRY, SOURCE)).toBe(SOURCE);
    registerWasiAsyncEntry(ENTRY);
    expect(applyPackagePatches(ENTRY, SOURCE)).not.toBe(SOURCE);
  });
});
