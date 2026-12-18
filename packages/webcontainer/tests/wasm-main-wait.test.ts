/**
 * Threaded wasm on a thread that may not block (worker/builtins/wasm-main-wait.ts).
 *
 * The browser half (vite 8 under concurrent requests) is
 * vite8-contention-browser.test.ts; this covers the rewrite and the polling.
 */
import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import { rewriteAtomicWaits, installWaitHook, mainThreadWait, registerWaitPump } from '../worker/builtins/wasm-main-wait.js';

const sec = (id: number, ...b: number[]) => [id, b.length, ...b];
const str = (s: string) => [s.length, ...Buffer.from(s)];

/**
 * (import "env" "memory" (memory 1 1 shared)) (table (export "t") 2 2 funcref)
 * (func (export "w") (param i32 i32 i64) (result i32) wait32 offset=8)
 * (func (export "k") (result i32) i32.const 254)  ;; encodes as 41 fe 01
 * (elem (i32.const 1) func $k)
 */
function moduleBytes(shared = true): Uint8Array {
  const wait = [0, 0x20, 0, 0x20, 1, 0x20, 2, 0xfe, 1, 2, 8, 0x0b];
  const konst = [0, 0x41, 0xfe, 1, 0x0b];
  return Uint8Array.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, 2, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f, 0x60, 0, 1, 0x7f),
    ...sec(2, 1, ...str('env'), ...str('memory'), 2, shared ? 3 : 1, 1, 1),
    ...sec(3, 2, 0, 1),
    ...sec(4, 1, 0x70, 1, 2, 2),
    ...sec(6, 1, 0x7f, 0, 0x41, 5, 0x0b),
    ...sec(7, 3, ...str('t'), 1, 0, ...str('w'), 0, 0, ...str('k'), 0, 1),
    ...sec(9, 1, 0, 0x41, 1, 0x0b, 1, 1),
    ...sec(10, 2, wait.length, ...wait, konst.length, ...konst),
  ]);
}

function setup(hooked: boolean) {
  const r = rewriteAtomicWaits(moduleBytes())!;
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const imports = { env: { memory } };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(r.bytes as BufferSource), imports);
  if (hooked) installWaitHook(instance, r.slot, imports);
  return { memory, view: new Int32Array(memory.buffer), x: instance.exports as Record<string, any> };
}

/** Set `view[index] = 1` from another thread after `ms`. */
function setLater(memory: WebAssembly.Memory, index: number, ms: number): Worker {
  return new Worker(
    'const {b,i,ms}=require("worker_threads").workerData; setTimeout(()=>Atomics.store(new Int32Array(b),i,1),ms)',
    { eval: true, workerData: { b: memory.buffer, i: index, ms } },
  );
}

describe('rewriteAtomicWaits', () => {
  it('leaves the rest of the module working, and look-alike bytes alone', () => {
    const { x } = setup(false);
    expect(x.k()).toBe(254);
    expect(x.t.length).toBe(3);
    expect(x.t.get(1)()).toBe(254);
  });

  it('waits natively until the hook is installed, as on a pool thread', () => {
    const { x, view } = setup(false);
    expect(x.w(0, 0, 1_000_000n)).toBe(2); // timed out
    view[2] = 7;
    expect(x.w(0, 0, -1n)).toBe(1); // offset=8 is index 2
  });

  it('returns null for a module without shared memory or waits', () => {
    expect(rewriteAtomicWaits(moduleBytes(false))).toBeNull();
    expect(rewriteAtomicWaits(new Uint8Array([1, 2, 3]))).toBeNull();
    const noWait = moduleBytes();
    const at = noWait.findIndex((b, i) => b === 0xfe && noWait[i + 1] === 1 && noWait[i + 2] === 2);
    noWait[at + 1] = 0; // memory.atomic.notify bytes: no wait32 left
    expect(rewriteAtomicWaits(noWait)).toBeNull();
  });
});

describe('the hook', () => {
  it('never sleeps: it works where Atomics.wait throws', async () => {
    const { x, memory, view } = setup(true);
    view[2] = 7;
    expect(x.w(0, 0, -1n)).toBe(1);
    view[2] = 0;
    expect(x.w(0, 0, 5_000_000n)).toBe(2);
    const worker = setLater(memory, 2, 50);
    const native = Atomics.wait;
    Atomics.wait = () => { throw new TypeError('Atomics.wait cannot be called in this context'); };
    try { expect(x.w(0, 0, -1n)).toBe(0); } finally { Atomics.wait = native; await worker.terminate(); }
  });

  it('serves requests while polling: the lock holder may be waiting on this thread', () => {
    const { memory, view } = setup(false);
    const off = registerWaitPump(() => { Atomics.store(view, 2, 1); return true; });
    try { expect(mainThreadWait(memory, 8, 0, -1n, 2000)).toBe(0); } finally { off(); }
  });

  it('gives up with an error instead of freezing the page', () => {
    const { memory } = setup(false);
    expect(() => mainThreadWait(memory, 8, 0, -1n, 30)).toThrow(/waited .* for a lock/);
  });
});
