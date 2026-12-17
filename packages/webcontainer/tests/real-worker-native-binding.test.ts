/**
 * The browser real-worker spawner must keep using the host's native Worker
 * even after guest code replaces `globalThis.Worker`.
 *
 * Measured failure (vite 8 build, 2026-12-17): napi-rs's wasi-worker.mjs runs
 * as a cooperative worker_threads file — in the page realm — and does
 * `Object.assign(globalThis, { Worker, self, ... })` with the guest's
 * worker_threads.Worker. The next eval-mode real worker then called the guest
 * class with a blob: URL, which stat'ed `/home/project/blob:http:` and died
 * with an unhandled ENOENT 'error' event.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createBrowserRealWorkerSpawner } from '../worker/real-worker-browser.js';

type G = Record<string, unknown>;
const g = globalThis as unknown as G;
const saved: Record<string, PropertyDescriptor | undefined> = {};
function stub(name: string, value: unknown): void {
  if (!(name in saved)) saved[name] = Object.getOwnPropertyDescriptor(g, name);
  Object.defineProperty(g, name, { value, configurable: true, writable: true });
}

afterEach(() => {
  for (const [name, desc] of Object.entries(saved)) {
    if (desc) Object.defineProperty(g, name, desc); else delete g[name];
    delete saved[name];
  }
});

describe('browser real-worker spawner binds the native Worker at registration', () => {
  it('spawns through the original Worker after globalThis.Worker is replaced', () => {
    const constructed: string[] = [];
    class NativeStub {
      onmessage: unknown = null; onerror: unknown = null;
      constructor(url: string) { constructed.push(`native:${url}`); }
      postMessage(): void { /* the spawn payload — not under test */ }
      terminate(): void { /* nothing to stop */ }
    }
    stub('crossOriginIsolated', true);
    stub('Worker', NativeStub);
    const urlCtor = globalThis.URL as unknown as { createObjectURL?: unknown };
    const savedCreate = urlCtor.createObjectURL;
    urlCtor.createObjectURL = () => 'blob:http://host/abc';
    try {
      const spawn = createBrowserRealWorkerSpawner();
      expect(spawn, 'stubbed host should count as cross-origin isolated').not.toBeNull();

      // What wasi-worker.mjs does to the realm it runs in.
      stub('Worker', class GuestWorker {
        constructor(f: string) { constructed.push(`guest:${f}`); throw new Error(`ENOENT: stat '${f}'`); }
      });

      spawn!({ source: 'void 0', workerData: null, threadId: 1 });
      expect(constructed).toEqual(['native:blob:http://host/abc']);
    } finally {
      urlCtor.createObjectURL = savedCreate;
    }
  });
});
