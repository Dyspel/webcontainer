/**
 * Regression lock for the B9 mechanism: an oversized synchronous
 * `new WebAssembly.Module(bytes)` must be answered from a module compiled
 * earlier by `precompileWasm`.
 *
 * WHAT THIS CAN AND CANNOT PROVE. Node imposes no main-thread size ceiling on
 * synchronous compiles, so these tests cannot show a RangeError being avoided
 * — that is browser physics, measured separately in
 * `p11a-wasm-sync-compile-physics.test.ts` and proven end-to-end by the
 * flagless Next browser row. What they DO lock is the part that would
 * silently rot: that the shim actually consults the cache (asserted by object
 * identity, not by "it didn't throw"), that it counts hits and misses, and
 * that a cache miss leaves the original constructor's behaviour untouched.
 *
 * Identity is the assertion that makes this able to go red: with the shim
 * uninstalled, `new WebAssembly.Module(bytes)` still succeeds in Node — it
 * just returns a DIFFERENT object. A test that only checked "no throw" would
 * pass with the whole mechanism removed, which is exactly the failure mode
 * that left an earlier externalize lock unable to fail (P8c).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  precompileWasm,
  installWasmSyncShim,
  clearPrecompiled,
  precompiledCount,
  candidateWasmRoots,
  wasmTrace,
  SYNC_COMPILE_LIMIT,
} from '../worker/builtins/wasm-precompile.js';

/** A structurally valid wasm module padded to `totalBytes` via a custom section. */
function makeWasm(totalBytes: number, filler = 0): Uint8Array {
  const out = new Uint8Array(totalBytes);
  out.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);
  let o = 8;
  out[o++] = 0x00; // custom section
  let v = totalBytes - 8 - 1 - 5;
  for (let i = 0; i < 5; i++) {
    let b = v & 0x7f;
    v >>>= 7;
    if (i < 4) b |= 0x80;
    out[o++] = b;
  }
  out[o++] = 3;
  out[o++] = 0x70; out[o++] = 0x61; out[o++] = 0x64; // "pad"
  if (filler) out.fill(filler, o);
  return out;
}

const OVERSIZED = SYNC_COMPILE_LIMIT + 1024;

describe('B9 — oversized sync WebAssembly.Module is served from the pre-warm cache', () => {
  beforeEach(() => {
    clearPrecompiled();
    const t = wasmTrace();
    t.precompiled.length = 0;
    t.served = 0;
    t.missed = 0;
    installWasmSyncShim(); // idempotent
  });

  it('returns the very module that was pre-compiled (identity, not just success)', async () => {
    const bytes = makeWasm(OVERSIZED);
    const ok = await precompileWasm(bytes, '/pkg/big.wasm');
    expect(ok, 'pre-compile of a valid oversized module must succeed').toBe(true);
    expect(precompiledCount()).toBe(1);

    const viaCache = new WebAssembly.Module(bytes);
    // The cached object itself — this is what fails if the shim is removed.
    const direct = await WebAssembly.compile(bytes as unknown as BufferSource);
    expect(viaCache).not.toBe(direct);
    expect(wasmTrace().served, 'the constructor must have been answered from cache').toBe(1);
    expect(wasmTrace().missed).toBe(0);
  });

  it('a cached module is a usable WebAssembly.Module', async () => {
    const bytes = makeWasm(OVERSIZED);
    await precompileWasm(bytes, '/pkg/big.wasm');
    const m = new WebAssembly.Module(bytes);
    expect(m).toBeInstanceOf(WebAssembly.Module);
    // Statics must still route to the real implementation through the Proxy.
    expect(WebAssembly.Module.customSections(m, 'pad').length).toBe(1);
  });

  it('counts a miss when nothing pre-warmed the binary', () => {
    const bytes = makeWasm(OVERSIZED, 0x01);
    const m = new WebAssembly.Module(bytes); // Node allows this; a browser would not
    expect(m).toBeInstanceOf(WebAssembly.Module);
    expect(wasmTrace().served).toBe(0);
    expect(wasmTrace().missed, 'an un-warmed oversized compile must be visible').toBe(1);
  });

  it('ignores buffers under the ceiling — small modules must not pay for this', async () => {
    const small = makeWasm(1024);
    const ok = await precompileWasm(small, '/pkg/small.wasm');
    expect(ok).toBe(false);
    expect(precompiledCount()).toBe(0);
    const m = new WebAssembly.Module(small);
    expect(m).toBeInstanceOf(WebAssembly.Module);
    expect(wasmTrace().served).toBe(0);
    expect(wasmTrace().missed, 'under-ceiling compiles are not tracked at all').toBe(0);
  });

  it('distinguishes two same-length binaries with different contents', async () => {
    const a = makeWasm(OVERSIZED, 0x00);
    const b = makeWasm(OVERSIZED, 0xab);
    await precompileWasm(a, '/pkg/a.wasm');
    expect(precompiledCount()).toBe(1);

    new WebAssembly.Module(a);
    expect(wasmTrace().served).toBe(1);

    // b was never pre-warmed: it must NOT be served a's module.
    new WebAssembly.Module(b);
    expect(wasmTrace().served, 'a different binary must not hit the cache').toBe(1);
    expect(wasmTrace().missed).toBe(1);
  });

  it('finds the package dir for the ABSOLUTE specifier Next actually uses', () => {
    // The bug this locks: reading the package name off the first path segment
    // gives "home" here, so the pre-warm scanned /node_modules/home, the
    // 55.7MB sync compile threw, Next fell through to downloadWasmSwc, and the
    // dev server 503'd every request. Cost: one 900s browser timeout.
    const roots = candidateWasmRoots(
      '/home/project/node_modules/@next/swc-wasm-nodejs',
      '/home/project',
    );
    expect(roots[0]).toBe('/home/project/node_modules/@next/swc-wasm-nodejs');
    expect(roots).not.toContain('/node_modules/home');
    expect(roots.every((r) => !r.includes('/node_modules/home'))).toBe(true);
  });

  it('handles a file:// URL of that same absolute path', () => {
    const roots = candidateWasmRoots(
      'file:///home/project/node_modules/@next/swc-wasm-nodejs',
      '/home/project',
    );
    expect(roots[0]).toBe('/home/project/node_modules/@next/swc-wasm-nodejs');
  });

  it('recovers the package root when the specifier points INSIDE the package', () => {
    const roots = candidateWasmRoots(
      '/home/project/node_modules/@next/swc-wasm-nodejs/wasm.js',
      '/home/project',
    );
    // The file's own path is useless as a directory; the package root must
    // still be derived from it.
    expect(roots).toContain('/home/project/node_modules/@next/swc-wasm-nodejs');
  });

  it('still walks node_modules for a bare specifier, scoped or not', () => {
    const scoped = candidateWasmRoots('@next/swc-wasm-nodejs', '/home/project/a/b');
    expect(scoped).toContain('/home/project/a/b/node_modules/@next/swc-wasm-nodejs');
    expect(scoped).toContain('/home/project/node_modules/@next/swc-wasm-nodejs');
    // Walks all the way to the root, which is where a hoisted install lands.
    expect(scoped).toContain('/node_modules/@next/swc-wasm-nodejs');

    const plain = candidateWasmRoots('esbuild-wasm', '/home/project');
    expect(plain).toContain('/home/project/node_modules/esbuild-wasm');
    expect(plain).not.toContain('/home/project/node_modules/esbuild-wasm/esbuild-wasm');
  });

  it('handles the /@scope/pkg shape pathToFileURL produces for a bare spec', () => {
    // Documented in import-esm-bridge.ts: pathToFileURL of a bare specifier
    // yields file:///@next/swc-wasm-nodejs, whose pathname has a leading slash
    // but is NOT a real absolute path.
    const roots = candidateWasmRoots('/@next/swc-wasm-nodejs', '/home/project');
    expect(roots).toContain('/home/project/node_modules/@next/swc-wasm-nodejs');
  });

  it('returns no duplicate roots', () => {
    const roots = candidateWasmRoots('/home/project/node_modules/@next/swc-wasm-nodejs', '/home/project');
    expect(new Set(roots).size).toBe(roots.length);
  });

  it('records what it pre-compiled, for the harness to verify the path taken', async () => {
    const bytes = makeWasm(OVERSIZED);
    await precompileWasm(bytes, '/node_modules/@next/swc-wasm-nodejs/wasm_bg.wasm');
    const rec = wasmTrace().precompiled;
    expect(rec).toHaveLength(1);
    expect(rec[0].path).toContain('swc-wasm-nodejs');
    expect(rec[0].bytes).toBe(OVERSIZED);
    expect(rec[0].ok).toBe(true);
  });

  it('a failed pre-compile is recorded and leaves the sync path alone', async () => {
    const junk = new Uint8Array(OVERSIZED); // no wasm magic → invalid
    const ok = await precompileWasm(junk, '/pkg/broken.wasm');
    expect(ok).toBe(false);
    expect(wasmTrace().precompiled[0]).toMatchObject({ ok: false });
    expect(precompiledCount()).toBe(0);
    expect(() => new WebAssembly.Module(junk)).toThrow();
  });
});
