/**
 * Real OS-thread Worker spawner — the Phase 6 escape hatch out of the
 * cooperative `worker_threads` emulation.
 *
 * # Why
 *
 * `worker/builtins/worker_threads.ts` historically runs every guest
 * Worker on the SAME event loop as the parent (see the file's prologue:
 * "COOPERATIVE EMULATION, NOT TRUE PARALLELISM"). CPU-bound work inside
 * a Worker blocks the main thread, `Atomics.wait`/`notify` never wakes
 * cross-thread (because there's no second thread), and SharedArrayBuffer
 * is degenerate (shared with… yourself).
 *
 * The Phase 6 exit criterion (`real_roadmap.md`):
 *   - `SAB` + `Atomics.wait` work cross-thread.
 *   - CPU-bound work in a Worker does NOT block the main thread (measured).
 *   - COOP+COEP flow documented.
 *
 * Closing that gap requires a real second OS thread. The host has two
 * such primitives:
 *
 *   1. **Browser**: `new Worker(blobURL)` — a real dedicated Web Worker.
 *      Requires the host page to be cross-origin-isolated (COOP+COEP)
 *      so `SharedArrayBuffer` is constructible. Documented in
 *      `docs/COOP-COEP.md`.
 *
 *   2. **Node test runner**: `new (require('node:worker_threads').Worker)`
 *      — Node's first-party real-thread primitive. SAB + cross-thread
 *      Atomics work natively. Used to keep the Phase 6 gate CI-testable
 *      under vitest, where `globalThis.Worker` isn't defined.
 *
 * Both environments expose the same `RealWorkerHandle` shape so the
 * `worker_threads.ts` builtin doesn't need to care which side it's on.
 *
 * # Contract
 *
 * A real-worker spawn:
 *   - Runs `source` as JavaScript in a fresh JS realm on a real OS
 *     thread.
 *   - Within `source`, three function locals are visible:
 *     `parentPort` (postMessage / onmessage / close), `workerData`
 *     (the SAB-or-cloneable payload passed at spawn time), and
 *     `threadId` (a parent-assigned positive integer).
 *   - `parentPort.postMessage(v)` in the worker is delivered as a
 *     `'message'` event on the parent-side handle. The reverse direction
 *     works too: `handle.postMessage(v)` is delivered as a `'message'`
 *     event on the worker-side `parentPort`.
 *   - SharedArrayBuffer values inside `workerData` or postMessage
 *     payloads ARE shared (same backing store). `Atomics.wait` /
 *     `Atomics.notify` MUST coordinate across the boundary.
 *   - Throw / unhandled-rejection / explicit `__exit(code)` in the
 *     worker fires `'error'` then `'exit'` on the parent-side handle.
 *
 * The implementation here is the smallest viable layer that satisfies
 * the contract — it does NOT try to expose `fs`/`require`/builtin
 * modules inside the real Worker. The Phase 6 target is the canonical
 * "give the worker a SAB and let it run a CPU loop" use case. Workers
 * that need `require('fs')` inside continue to use the cooperative
 * emulation path (which already shares the parent's VFS).
 */

/**
 * Events emitted on the parent-side handle.
 *
 * `online` fires once the worker realm has finished bootstrapping and
 * is ready to receive `postMessage`. `message` carries any value the
 * worker posts. `error` carries unhandled exceptions inside the worker
 * realm (serialised — Error objects round-trip with message+stack).
 * `exit` is the last event; after it fires no further events arrive.
 */
export interface RealWorkerHandle {
  postMessage(value: unknown, transferList?: unknown[]): void;
  terminate(): void;
  on(event: 'message', fn: (value: unknown) => void): void;
  on(event: 'error', fn: (err: Error) => void): void;
  on(event: 'exit', fn: (code: number) => void): void;
  on(event: 'online', fn: () => void): void;
}

/**
 * Spawn arguments. `source` is plain JS; the bootstrap wraps it so
 * `parentPort`, `workerData`, `threadId` are visible as function
 * locals (matching Node's eval-mode Worker shape).
 */
export interface RealWorkerSpawnArgs {
  source: string;
  workerData: unknown;
  threadId: number;
}

/**
 * A spawner: given args, hand back a handle for the parent. The
 * implementation is environment-specific.
 */
export type RealWorkerSpawner = (args: RealWorkerSpawnArgs) => RealWorkerHandle;

/**
 * Build the worker-side bootstrap source. The bootstrap is the SAME
 * for Node and browser — it speaks a tiny `postMessage`/`onmessage`
 * dialect on `globalThis` (`self` in browser, the parentPort of the
 * underlying `worker_threads` worker in Node, abstracted by the
 * environment's adapter).
 *
 * The bootstrap is plain ES5-ish on purpose: it has to run inside any
 * fresh JS realm without bundler help.
 */
export function buildBootstrapSource(): string {
  return `
"use strict";
(function bootstrap(){
  // The host adapter MUST install __wc_realworker_io on globalThis
  // before this script runs. It exposes a tiny duplex channel that the
  // bootstrap uses to talk to the parent-side handle:
  //   io.postToParent(value)        — outbound message
  //   io.setOnMessage(fn)           — inbound message handler
  //   io.signalReady()              — fire 'online' on the parent
  //   io.reportError(errLike)       — fire 'error' then 'exit(1)'
  //   io.exit(code)                 — fire 'exit(code)' and stop
  var io = globalThis.__wc_realworker_io;
  if (!io) {
    // Nothing we can do — there's no channel to even report this on.
    throw new Error('__wc_realworker_io missing from worker realm');
  }

  // The host adapter passes the spawn-time payload here:
  //   { source, workerData, threadId }
  var spawn = globalThis.__wc_realworker_spawn;
  if (!spawn || typeof spawn.source !== 'string') {
    io.reportError(new Error('__wc_realworker_spawn missing from worker realm'));
    return;
  }

  // ----- parentPort: the worker-side end of the duplex channel. -----
  // Shape kept minimal but Node-compatible. The cooperative-emulation
  // EmulatedPort is richer; that's fine — packages that need the rich
  // API stay on the cooperative path.
  var listeners = { message: [], close: [] };
  var closed = false;
  var parentPort = {
    postMessage: function(value){
      if (closed) return;
      io.postToParent(value);
    },
    on: function(event, fn){
      if (event !== 'message' && event !== 'close') return parentPort;
      listeners[event].push(fn);
      return parentPort;
    },
    once: function(event, fn){
      var wrapper = function(v){
        parentPort.off(event, wrapper);
        fn(v);
      };
      return parentPort.on(event, wrapper);
    },
    off: function(event, fn){
      var arr = listeners[event];
      if (!arr) return parentPort;
      var i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
      return parentPort;
    },
    removeListener: function(event, fn){ return parentPort.off(event, fn); },
    addListener: function(event, fn){ return parentPort.on(event, fn); },
    close: function(){
      if (closed) return;
      closed = true;
      var arr = listeners.close.slice();
      for (var i = 0; i < arr.length; i++) {
        try { arr[i](); } catch(_){ }
      }
      io.exit(0);
    },
    // ref/unref are no-ops in this minimal port — the worker's life is
    // bounded by the host adapter's lifecycle, not by handle counts.
    ref: function(){ return parentPort; },
    unref: function(){ return parentPort; }
  };

  io.setOnMessage(function(value){
    var arr = listeners.message.slice();
    for (var i = 0; i < arr.length; i++) {
      try { arr[i](value); }
      catch (err) { io.reportError(err); }
    }
  });

  // Worker-side process.exit shim. Used by the bootstrap's catch
  // blocks; guest code can also call __exit(code) directly if it
  // wants Node-shape termination.
  function __exit(code){
    if (closed) return; // idempotent — re-entry via a shimmed process.exit must not loop
    closed = true;
    io.exit(typeof code === 'number' ? code : 0);
  }
  globalThis.__exit = __exit;

  // Wrap the guest source in a function with the Node-shape locals.
  // Async errors (rejected promises, setImmediate callbacks) become
  // reported errors via the global handler the adapter installs.
  var fn;
  try {
    fn = new Function(
      'parentPort', 'workerData', 'isMainThread', 'threadId', '__exit',
      spawn.source
    );
  } catch (compileErr) {
    io.reportError(compileErr);
    return;
  }

  io.signalReady();

  try {
    var ret = fn(parentPort, spawn.workerData, false, spawn.threadId, __exit);
    // Top-level await produces a Promise. We don't auto-exit on its
    // resolution — let the worker's explicit close()/exit() govern
    // lifecycle, mirroring Node.
    if (ret && typeof ret.then === 'function') {
      ret.then(undefined, function(err){ io.reportError(err); });
    }
  } catch (err) {
    io.reportError(err);
  }
})();
`;
}
