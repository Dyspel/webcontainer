/**
 * Browser-side `RealWorkerSpawner` — backs Phase 6 real-thread workers
 * with `new Worker(blobURL)` when the runtime is hosted in a real
 * browser.
 *
 * # Requirements
 *
 * For this to work the host page MUST be cross-origin-isolated:
 *   - `Cross-Origin-Opener-Policy: same-origin`
 *   - `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`)
 *
 * Without those headers `SharedArrayBuffer` is undefined and the
 * Phase 6 contract (SAB transfer + cross-thread `Atomics.wait/notify`)
 * cannot be satisfied. See `docs/COOP-COEP.md` for the integration
 * guide and a working example of header setup.
 *
 * `createBrowserRealWorkerSpawner()` returns `null` if the host is
 * not cross-origin-isolated — the caller is expected to fall back to
 * cooperative emulation in that case.
 *
 * # Bootstrap delivery
 *
 * The worker source is delivered as a Blob URL:
 *   1. Build the bootstrap from `real-worker-spawner.ts`.
 *   2. Prepend an adapter that wires `self.postMessage` /
 *      `self.onmessage` to the bootstrap's `__wc_realworker_io`.
 *   3. Wrap as a `Blob` with `type: 'application/javascript'`.
 *   4. `URL.createObjectURL` → `new Worker(url)`.
 *   5. Send the spawn payload (source, workerData, threadId) as the
 *      first postMessage. The bootstrap waits for it before evaluating.
 *
 * SABs inside `workerData` round-trip via Worker.postMessage because
 * the structured clone algorithm treats SharedArrayBuffer as a shared
 * reference, not a copy.
 */

import { buildBootstrapSource, type RealWorkerHandle, type RealWorkerSpawner, type RealWorkerSpawnArgs } from './real-worker-spawner.js';

/**
 * Check the host can support real workers + cross-thread Atomics.
 *
 * Both gates must pass:
 *   - `globalThis.Worker` exists (we're in a browser-like realm).
 *   - `crossOriginIsolated` is true (SAB is constructible).
 *
 * Returns false in test runners (Node, jsdom) — those should use the
 * Node spawner from `real-worker-node.ts` instead.
 */
export function hostSupportsRealWorkers(): boolean {
  const g = globalThis as { Worker?: unknown; crossOriginIsolated?: boolean; SharedArrayBuffer?: unknown };
  if (typeof g.Worker !== 'function') return false;
  if (typeof g.SharedArrayBuffer !== 'function') return false;
  // `crossOriginIsolated` is the standard global. Some test envs
  // fake `globalThis.Worker` without isolation — guard against that.
  return g.crossOriginIsolated === true;
}

/**
 * Adapter source — prepended to the bootstrap before being turned
 * into a Blob URL. Wires the browser's `self`-based postMessage API
 * into the `__wc_realworker_io` shape the bootstrap consumes.
 *
 * The adapter buffers messages received before the bootstrap's
 * `setOnMessage` handler is installed. The first message is always
 * the spawn payload (source, workerData, threadId).
 */
function buildBrowserAdapterSource(): string {
  return `
"use strict";
(function adapter(){
  var spawnReceived = false;
  var preSpawnBuffer = [];
  var onMessageHandler = null;

  function dispatch(value){
    if (onMessageHandler) onMessageHandler(value);
    else preSpawnBuffer.push(value);
  }

  self.onmessage = function(ev){
    var data = ev.data;
    if (!spawnReceived && data && data.__wcRealWorker === 'spawn') {
      spawnReceived = true;
      globalThis.__wc_realworker_spawn = {
        source: data.source,
        workerData: data.workerData,
        threadId: data.threadId,
      };
      // Now that we have the spawn payload, run the bootstrap. The
      // bootstrap calls io.signalReady() once it's installed its
      // own onmessage handler.
      try { runBootstrap(); } catch (err) { reportError(err); }
      return;
    }
    if (data && data.__wcRealWorker === 'message') {
      dispatch(data.value);
    }
  };

  function reportError(err){
    try {
      self.postMessage({
        __wcRealWorker: 'error',
        message: err && err.message ? String(err.message) : String(err),
        stack: err && err.stack ? String(err.stack) : undefined,
        name: err && err.name ? String(err.name) : 'Error',
      });
      self.postMessage({ __wcRealWorker: 'exit', code: 1 });
    } catch (_){ /* parent gone */ }
    setTimeout(function(){ self.close(); }, 0);
  }

  // Forward uncaught errors / rejections through the same channel
  // so the parent-side handle sees them.
  self.onerror = function(_msg, _src, _line, _col, err){
    reportError(err || new Error(String(_msg)));
    return true;
  };
  self.onunhandledrejection = function(ev){
    reportError(ev.reason || new Error('unhandled rejection'));
  };

  globalThis.__wc_realworker_io = {
    postToParent: function(value){
      self.postMessage({ __wcRealWorker: 'message', value: value });
    },
    setOnMessage: function(fn){
      onMessageHandler = fn;
      // Drain any messages that arrived before the bootstrap
      // installed its handler.
      while (preSpawnBuffer.length > 0) {
        var v = preSpawnBuffer.shift();
        try { fn(v); } catch (err) { reportError(err); }
      }
    },
    signalReady: function(){
      self.postMessage({ __wcRealWorker: 'online' });
    },
    reportError: reportError,
    exit: function(code){
      try {
        self.postMessage({ __wcRealWorker: 'exit', code: typeof code === 'number' ? code : 0 });
      } catch(_){ }
      setTimeout(function(){ self.close(); }, 0);
    },
  };

  // Defined here, called above after we receive the spawn payload.
  function runBootstrap(){
    ${'/* bootstrap source inlined below */'}
    // Inserted by the spawner factory at blob-build time.
    __WC_BOOTSTRAP__();
  }

  globalThis.__WC_BOOTSTRAP__ = function(){
    ${buildBootstrapSource()}
  };
})();
`;
}

/**
 * Listener bag — same shape as the Node spawner uses. Kept private to
 * each handle.
 */
interface Listeners {
  message: Array<(v: unknown) => void>;
  error: Array<(e: Error) => void>;
  exit: Array<(c: number) => void>;
  online: Array<() => void>;
}

/**
 * Public factory: returns a `RealWorkerSpawner` backed by Web Workers,
 * or `null` if the host isn't cross-origin-isolated.
 */
export function createBrowserRealWorkerSpawner(): RealWorkerSpawner | null {
  if (!hostSupportsRealWorkers()) return null;

  // Bound now, at registration (first NodeRuntime, before any guest code).
  // A cooperative worker_threads file runs in THIS realm, and napi-rs's
  // wasi-worker.mjs does `Object.assign(globalThis, { Worker, self, ... })`
  // with the guest's worker_threads.Worker, so a lookup at spawn time
  // could construct a guest Worker from a blob: URL.
  const NativeWorker = (globalThis as unknown as { Worker: typeof Worker }).Worker;

  // Cache the blob URL — every spawn uses the same bootstrap source,
  // so we only need to mint one. The URL stays valid for the lifetime
  // of the document.
  let cachedUrl: string | null = null;
  function getWorkerUrl(): string {
    if (cachedUrl) return cachedUrl;
    const blob = new Blob([buildBrowserAdapterSource()], { type: 'application/javascript' });
    cachedUrl = URL.createObjectURL(blob);
    return cachedUrl;
  }

  return function spawn(args: RealWorkerSpawnArgs): RealWorkerHandle {
    const listeners: Listeners = { message: [], error: [], exit: [], online: [] };
    let exited = false;

    const w = new NativeWorker(getWorkerUrl(), { type: 'classic' });

    function fireExit(code: number) {
      if (exited) return;
      exited = true;
      for (const fn of listeners.exit.slice()) {
        try { fn(code); } catch { /* swallow */ }
      }
      try { w.terminate(); } catch { /* already dead */ }
    }

    w.onmessage = (ev: MessageEvent) => {
      const r = ev.data as { __wcRealWorker?: string; value?: unknown; code?: number; message?: string; stack?: string; name?: string };
      if (!r || !r.__wcRealWorker) return;
      switch (r.__wcRealWorker) {
        case 'online':
          for (const fn of listeners.online.slice()) {
            try { fn(); } catch { /* swallow */ }
          }
          break;
        case 'message':
          for (const fn of listeners.message.slice()) {
            try { fn(r.value); } catch { /* swallow */ }
          }
          break;
        case 'error': {
          const err = new Error(r.message ?? 'worker error');
          err.name = r.name ?? 'Error';
          if (r.stack) err.stack = r.stack;
          for (const fn of listeners.error.slice()) {
            try { fn(err); } catch { /* swallow */ }
          }
          break;
        }
        case 'exit':
          fireExit(typeof r.code === 'number' ? r.code : 0);
          break;
      }
    };

    w.onerror = (ev: ErrorEvent) => {
      const err = new Error(ev.message || 'worker error');
      for (const fn of listeners.error.slice()) {
        try { fn(err); } catch { /* swallow */ }
      }
    };

    // Send the spawn payload. SABs inside workerData are preserved
    // by structured clone — that's the whole point.
    w.postMessage({
      __wcRealWorker: 'spawn',
      source: args.source,
      workerData: args.workerData,
      threadId: args.threadId,
    });

    const handle: RealWorkerHandle = {
      postMessage(value: unknown, transferList?: unknown[]) {
        if (exited) return;
        const wrapped = { __wcRealWorker: 'message', value };
        if (transferList && transferList.length > 0) {
          w.postMessage(wrapped, transferList as Transferable[]);
        } else {
          w.postMessage(wrapped);
        }
      },
      terminate() {
        fireExit(1);
      },
      on(event: 'message' | 'error' | 'exit' | 'online', fn: (...args: never[]) => void) {
        (listeners[event] as Array<(...args: unknown[]) => void>).push(fn as (...args: unknown[]) => void);
      },
    };
    return handle;
  };
}
