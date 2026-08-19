/**
 * P33b — the worker file hook applies package patches.
 *
 * `require()` patches a module's source itself before handing it to
 * evalModule, and evalModule does not patch. The filename-mode
 * `worker_threads` path does not go through require(), so its entry was the
 * one module in the system upstream-bug patches never reached.
 *
 * It cost a browser run to see: a patch registered for napi-rs's wasi pool
 * worker logged neither APPLIED nor NO-MATCH, and the two explanations —
 * "the file never got there" and "it got there under another name" — are
 * indistinguishable from the outside. A worker-file trace showed it arriving
 * under exactly the expected path, which left only "nothing patches here".
 *
 * This is the third wrapper to be caught missing a source transform the main
 * path has (main evalModule, ESM-retry, worker file hook), so it is locked
 * rather than left to the browser row.
 */
import { describe, it, expect } from 'vitest';
import { createWorkerFileHook } from '../worker/worker-file-hook.js';

function makeHook(source: string, applyPatches: (p: string, s: string) => string) {
  const evaluated: { source?: string; filename?: string } = {};
  const wt: Record<string, unknown> = {
    isMainThread: true, parentPort: null, workerData: null, threadId: 0,
  };
  const hook = createWorkerFileHook({
    readSource: () => source,
    workerThreadsBuiltin: wt,
    evalAsModule: (src, filename) => { evaluated.source = src; evaluated.filename = filename; return undefined; },
    applyPatches,
  });
  return { hook, evaluated };
}

const PORT = {
  postMessage: () => {},
  close: () => {},
  on: () => {},
} as unknown as Parameters<ReturnType<typeof createWorkerFileHook>>[1]['port'];

describe('P33b: worker file hook applies package patches', () => {
  it('evaluates the PATCHED source, not the raw file', () => {
    const { hook, evaluated } = makeHook(
      'return instantiateNapiModuleSync(wasmModule, {})',
      (_p, s) => s.replace('instantiateNapiModuleSync', 'ASYNC_INSTANTIATE'),
    );
    hook('/home/project/node_modules/@rolldown/binding-wasm32-wasi/wasi-worker.mjs', {
      workerData: null, port: PORT, threadId: 1,
    });
    expect(evaluated.source).toBe('return ASYNC_INSTANTIATE(wasmModule, {})');
  });

  it('passes the resolved path as the patch key', () => {
    const seen: string[] = [];
    const { hook } = makeHook('x', (p, s) => { seen.push(p); return s; });
    // file:// is normalised before anything downstream sees it, so the patch
    // key must be the plain path — matching what require() would use.
    hook('file:///home/project/w.mjs', { workerData: null, port: PORT, threadId: 2 });
    expect(seen).toEqual(['/home/project/w.mjs']);
  });
});
