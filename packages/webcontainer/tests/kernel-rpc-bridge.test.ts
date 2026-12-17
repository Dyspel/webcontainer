/**
 * `KernelRpc` over the sync bridge, against a REAL thread.
 *
 * Milestone 1 of real file-mode workers (worker/real-file-workers.md): a
 * runtime on another thread must see the kernel exactly as the main thread
 * does — bytes intact, errors as the kernel threw them, optional methods
 * present only when the owner has them — and files larger than the bridge's
 * default 8 MB window (rolldown's .wasm is 10.9 MB) must still arrive.
 *
 * The child is the real module, bundled with esbuild, not a re-implementation.
 */
import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncBridgeBuffers, SYNC_DATA_BYTES } from '../worker/sync-bridge.js';
import { serveKernelRpc, kernelRpcMethodsOf } from '../worker/kernel-rpc-bridge.js';
import type { KernelRpc } from '../worker/node-runtime.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const CHILD_ENTRY = `
import { parentPort, workerData } from 'node:worker_threads';
import { createKernelRpcProxy } from '../worker/kernel-rpc-bridge.ts';

const rpc = createKernelRpcProxy(
  { control: workerData.control, data: workerData.data },
  () => parentPort.postMessage({ kind: 'rpc' }),
  workerData.methods,
);
const out = {};
const thrown = (fn) => { try { fn(); return null; } catch (e) {
  return { type: typeof e, isError: e instanceof Error, message: e instanceof Error ? e.message : String(e), code: e && e.code };
} };
try {
  const all = new Uint8Array(256); for (let i = 0; i < 256; i++) all[i] = i;
  rpc.fsWriteFile('/bin.dat', all);
  const back = rpc.fsReadFile('/bin.dat');
  out.binaryIsU8 = back instanceof Uint8Array;
  out.binaryIntact = back.length === 256 && back.every((b, i) => b === i);
  const big = rpc.fsReadFile('/big.wasm');
  out.bigLength = big.length;
  out.bigTail = Array.from(big.subarray(big.length - 4));
  out.utf8 = rpc.fsReadFileUtf8('/hello.txt');
  out.writeReturns = rpc.fsWriteFileStr('/w.txt', 'written by the thread');
  out.exists = [rpc.fsExists('/w.txt'), rpc.fsExists('/nope')];
  out.readdir = JSON.parse(rpc.fsReaddir('/'));
  out.resolve = rpc.nodeResolve('fs', '/');
  out.stringError = thrown(() => rpc.fsReadFile('/missing'));
  out.codedError = thrown(() => rpc.fsMkdir('/w.txt', false));
  out.optional = { fsSymlink: typeof rpc.fsSymlink, fsReadlink: typeof rpc.fsReadlink, fsRm: typeof rpc.fsRm };
  const N = 2000; const t0 = performance.now();
  for (let i = 0; i < N; i++) rpc.fsExists('/hello.txt');
  out.usPerCall = ((performance.now() - t0) * 1000) / N;
  parentPort.postMessage({ kind: 'done', out });
} catch (e) {
  parentPort.postMessage({ kind: 'fail', message: String(e && e.stack || e) });
}
`;

function bundleChild(): string {
  const r = buildSync({
    stdin: { contents: CHILD_ENTRY, resolveDir: HERE, sourcefile: 'child.mjs', loader: 'js' },
    bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
  });
  return r.outputFiles[0].text;
}

/** An in-memory kernel that fails the way the real one does. */
function fakeKernel(files: Map<string, Uint8Array>): KernelRpc {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const read = (p: string): Uint8Array => {
    const f = files.get(p);
    // wasm-bindgen kernel errors are bare strings.
    if (!f) throw `ENOENT: no such file or directory, open '${p}'`;
    return f;
  };
  return {
    nodeResolve: (s: string) => ({ type: 'builtin', path: s }),
    fsReadFile: read,
    fsReadFileUtf8: (p: string) => dec.decode(read(p)),
    fsWriteFile: (p: string, d: Uint8Array) => { files.set(p, new Uint8Array(d)); },
    fsWriteFileStr: (p: string, d: string) => { files.set(p, enc.encode(d)); },
    fsExists: (p: string) => files.has(p),
    fsMkdir: (p: string) => {
      if (files.has(p)) {
        const e = new Error(`EEXIST: file already exists, mkdir '${p}'`) as Error & { code: string };
        e.code = 'EEXIST';
        throw e;
      }
    },
    fsReaddir: () => JSON.stringify([...files.keys()].map((k) => k.slice(1)).sort()),
    fsRm: (p: string) => { files.delete(p); },
    fsRename: (a: string, b: string) => { files.set(b, read(a)); files.delete(a); },
    // No fsSymlink / fsReadlink / fsReaddirWithTypes: fs must see them absent.
  };
}

describe('KernelRpc across a real thread', () => {
  it('bytes, large files, errors and optional methods arrive as on the main thread', async () => {
    const BIG = 12 * 1024 * 1024; // larger than the default window
    expect(BIG).toBeGreaterThan(SYNC_DATA_BYTES);
    const big = new Uint8Array(BIG); big.set([0xde, 0xad, 0xbe, 0xef], BIG - 4);
    const files = new Map<string, Uint8Array>([
      ['/hello.txt', new TextEncoder().encode('héllo')],
      ['/big.wasm', big],
    ]);
    const kernel = fakeKernel(files);
    const buffers = createSyncBridgeBuffers()!;

    const worker = new Worker(bundleChild(), {
      eval: true,
      workerData: { control: buffers.control, data: buffers.data, methods: kernelRpcMethodsOf(kernel) },
    });
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child timed out')), 30_000);
      worker.on('message', (m: { kind: string; out?: Record<string, unknown>; message?: string }) => {
        if (m.kind === 'rpc') serveKernelRpc(buffers, kernel);
        else if (m.kind === 'done') { clearTimeout(timer); resolve(m.out!); }
        else if (m.kind === 'fail') { clearTimeout(timer); reject(new Error(m.message)); }
      });
      worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    await worker.terminate();

    // eslint-disable-next-line no-console
    console.log(`[kernel-rpc-bridge] round trip: ${(result.usPerCall as number).toFixed(1)} µs/call`);
    expect(result.binaryIsU8).toBe(true);
    expect(result.binaryIntact).toBe(true);
    expect(result.bigLength).toBe(BIG);
    expect(result.bigTail).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(result.utf8).toBe('héllo');
    expect(result.writeReturns).toBeUndefined();
    expect(new TextDecoder().decode(files.get('/w.txt'))).toBe('written by the thread');
    expect(result.exists).toEqual([true, false]);
    expect(result.readdir).toEqual(['big.wasm', 'bin.dat', 'hello.txt', 'w.txt']);
    expect(result.resolve).toEqual({ type: 'builtin', path: 'fs' });
    // A bare-string kernel error stays a bare string with the same text…
    expect(result.stringError).toEqual({
      type: 'string', isError: false, message: "ENOENT: no such file or directory, open '/missing'", code: undefined,
    });
    // …and an Error keeps its message and code.
    expect(result.codedError).toEqual({
      type: 'object', isError: true, message: "EEXIST: file already exists, mkdir '/w.txt'", code: 'EEXIST',
    });
    expect(result.optional).toEqual({ fsSymlink: 'undefined', fsReadlink: 'undefined', fsRm: 'function' });
  }, 60_000);
});
