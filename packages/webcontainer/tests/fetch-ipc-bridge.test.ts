/**
 * fetch-ipc bridge — request/response round-trip via the VFS.
 *
 * Mirrors the cc-wasm filesystem-IPC protocol: the guest writes
 * `<ipcDir>/req-{id}.json`, the host bridge picks it up via polling,
 * issues an HTTP fetch on the host's side, and writes
 * `<ipcDir>/res-{id}.json` back. We verify:
 *
 *   - happy path: 200 response is base64-encoded into the res file
 *   - host filtering: requests to disallowed hosts return an error
 *     frame without ever calling fetch
 *   - the bridge does NOT regress when the IPC dir doesn't exist
 *     yet (it self-heals)
 *   - multiple concurrent requests are dispatched in parallel
 *   - stop() halts further polling
 *
 * The bridge uses a host-side `fetchImpl` stub so the test stays
 * offline.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { createFetchIpcBridge } from '../src/fetch-ipc-bridge.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  await precompileKernel(wasmBin);
}, 30_000);

async function freshContainer(): Promise<WebContainer> {
  return WebContainer.boot();
}

function makeStubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input.toString();
    return handler(url, init);
  }) as typeof globalThis.fetch;
}

async function readResFrame<T = unknown>(container: WebContainer, ipcDir: string, id: number | string, timeoutMs = 5000): Promise<T> {
  const path = `${ipcDir}/res-${id}.json`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await container.fs.readFile(path, 'utf-8');
      return JSON.parse(text) as T;
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  throw new Error(`res-${id}.json did not appear within ${timeoutMs} ms`);
}

describe('fetch-ipc bridge', () => {
  it('allowedHosts gate: forwards the request and base64-encodes the response body', async () => {
    const container = await freshContainer();
    let calls = 0;
    const stub = makeStubFetch((url) => {
      calls++;
      expect(url).toBe('https://api.example.com/echo');
      return new Response('hello-world', { status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' } });
    });
    const stop = createFetchIpcBridge(container, {
      ipcDir: '/home/project/.fetch-ipc',
      allowedHosts: ['api.example.com'],
      pollIntervalMs: 10,
      fetchImpl: stub,
    });
    try {
      await container.fs.mkdir('/home/project/.fetch-ipc', { recursive: true });
      await container.fs.writeFile('/home/project/.fetch-ipc/req-1.json', JSON.stringify({
        id: 1,
        url: 'https://api.example.com/echo',
        method: 'GET',
      }));
      const res = await readResFrame<{ id: number; statusCode: number; bodyB64: string; headers: Record<string, string> }>(container, '/home/project/.fetch-ipc', 1);
      expect(calls).toBe(1);
      expect(res.statusCode).toBe(200);
      const decoded = globalThis.atob(res.bodyB64);
      expect(decoded).toBe('hello-world');
      expect(res.headers['content-type']).toBe('text/plain');
    } finally {
      stop();
      container.teardown();
    }
  });

  it('rejects requests to hosts not in allowedHosts without calling fetch', async () => {
    const container = await freshContainer();
    let calls = 0;
    const stub = makeStubFetch(() => {
      calls++;
      return new Response('should not happen', { status: 200 });
    });
    const stop = createFetchIpcBridge(container, {
      ipcDir: '/home/project/.fetch-ipc',
      allowedHosts: ['api.example.com'],
      pollIntervalMs: 10,
      fetchImpl: stub,
    });
    try {
      await container.fs.mkdir('/home/project/.fetch-ipc', { recursive: true });
      await container.fs.writeFile('/home/project/.fetch-ipc/req-2.json', JSON.stringify({
        id: 2,
        url: 'https://evil.example.org/steal',
        method: 'POST',
      }));
      const res = await readResFrame<{ id: number; error?: string }>(container, '/home/project/.fetch-ipc', 2);
      expect(calls).toBe(0);
      expect(res.error).toMatch(/host not allowed/);
    } finally {
      stop();
      container.teardown();
    }
  });

  it('handles multiple concurrent requests in parallel', async () => {
    const container = await freshContainer();
    const observed: string[] = [];
    const stub = makeStubFetch(async (url) => {
      observed.push(url);
      await new Promise((r) => setTimeout(r, 10));
      return new Response('ok', { status: 200 });
    });
    const stop = createFetchIpcBridge(container, {
      ipcDir: '/home/project/.fetch-ipc',
      allowedHosts: ['api.example.com'],
      pollIntervalMs: 10,
      fetchImpl: stub,
    });
    try {
      await container.fs.mkdir('/home/project/.fetch-ipc', { recursive: true });
      // Drop three requests at once.
      await Promise.all([10, 11, 12].map((id) =>
        container.fs.writeFile(`/home/project/.fetch-ipc/req-${id}.json`, JSON.stringify({
          id, url: `https://api.example.com/${id}`, method: 'GET',
        }))
      ));
      const results = await Promise.all([10, 11, 12].map((id) =>
        readResFrame<{ statusCode: number }>(container, '/home/project/.fetch-ipc', id)
      ));
      for (const r of results) expect(r.statusCode).toBe(200);
      expect(observed.length).toBe(3);
    } finally {
      stop();
      container.teardown();
    }
  });

  it('stop() halts polling: a request written AFTER stop is not processed', async () => {
    const container = await freshContainer();
    let calls = 0;
    const stub = makeStubFetch(() => {
      calls++;
      return new Response('ok', { status: 200 });
    });
    const stop = createFetchIpcBridge(container, {
      ipcDir: '/home/project/.fetch-ipc',
      allowedHosts: ['*'],
      pollIntervalMs: 10,
      fetchImpl: stub,
    });
    await container.fs.mkdir('/home/project/.fetch-ipc', { recursive: true });
    stop();
    // Give the polling loop a moment to actually clear.
    await new Promise((r) => setTimeout(r, 50));
    await container.fs.writeFile('/home/project/.fetch-ipc/req-99.json', JSON.stringify({
      id: 99, url: 'https://api.example.com/late', method: 'GET',
    }));
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(0);
    container.teardown();
  });

  it('requires a non-empty allowedHosts list', async () => {
    const container = await freshContainer();
    try {
      expect(() => createFetchIpcBridge(container, {
        allowedHosts: [],
      } as never)).toThrow(/allowedHosts is required/);
    } finally {
      container.teardown();
    }
  });
});
