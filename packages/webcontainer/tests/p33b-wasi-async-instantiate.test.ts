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

/** The lines the patch anchors to, verbatim from binding 1.2.5. */
const SOURCE = [
  'const {',
  '  createOnMessage: __wasmCreateOnMessageForFsProxy,',
  '  getDefaultContext: __emnapiGetDefaultContext,',
  '  instantiateNapiModuleSync: __emnapiInstantiateNapiModuleSync,',
  "} = require('@napi-rs/wasm-runtime')",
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

    // The async twin comes from the same destructure as the sync one, so
    // the patch never names a package the binding itself does not load
    // (rolldown 1.5 bundles its runtime and has no @napi-rs/wasm-runtime).
    expect(out).toContain('instantiateNapiModule: __wcInstantiateNapiModuleAsync');
    expect(out).toContain('await __wcInstantiateNapiModuleAsync(__wasmFile, {');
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

  it('the pool worker instantiates asynchronously too', () => {
    // napi-rs re-instantiates the same oversized module inside each pool
    // worker. In Node those are real OS threads, where the ceiling does not
    // apply; here they are filename-mode worker_threads Workers, which run
    // cooperatively on the caller's event loop by design — so that
    // instantiate lands on the main thread and throws.
    const worker = '/home/project/node_modules/@rolldown/binding-wasm32-wasi/wasi-worker.mjs';
    const src = [
      'const handler = new MessageHandler({',
      '  onLoad({ wasmModule, wasmMemory }) {',
      '    return instantiateNapiModuleSync(wasmModule, {',
      '      childThread: true,',
      '    })',
      '  },',
      '})',
    ].join('\n');

    registerWasiAsyncEntry(worker);
    const out = applyPackagePatches(worker, src);
    expect(out).toContain("return require('@napi-rs/wasm-runtime').instantiateNapiModule(wasmModule, {");
    expect(out).not.toContain('instantiateNapiModuleSync(');
  });

  it('the .cjs and .mjs patches do not cross-apply', () => {
    // Separate ids so a NO-MATCH trace still means upstream drift rather
    // than "this patch was never meant for this file".
    const worker = '/home/project/node_modules/@rolldown/binding-wasm32-wasi/wasi-worker.mjs';
    registerWasiAsyncEntry(worker);
    // The .cjs patch's anchors are absent from a worker file: unchanged.
    expect(applyPackagePatches(worker, 'module.exports = __napiModule.exports'))
      .toBe('module.exports = __napiModule.exports');
  });

  it('registration is what gates the patch, not the filename', () => {
    expect(applyPackagePatches(ENTRY, SOURCE)).toBe(SOURCE);
    registerWasiAsyncEntry(ENTRY);
    expect(applyPackagePatches(ENTRY, SOURCE)).not.toBe(SOURCE);
  });
});
