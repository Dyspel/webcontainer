/**
 * P1a contract — the isolated boot path is fully self-contained.
 *
 * Proves, in the default (Node) suite:
 *   1. The iframe srcdoc carries a sealing CSP (default-src 'none',
 *      connect-src 'none' unless allowlisted) and references NO
 *      http(s) URL anywhere — nothing for the document to fetch.
 *   2. The packaged runtime bundle exists, hash-matches, and contains
 *      the entry markers (wasm-bytes guard, recursion marker).
 *   3. bootIsolatedIframe, run against a fake DOM, posts the DEFAULT
 *      bundle + the wasm bytes into the iframe on a MessageChannel —
 *      and the host performs ZERO fetch() calls in the process when
 *      bytes are supplied.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { bootIsolatedIframe, buildSrcDoc } from '../src/isolation/iframe-host.js';
import {
  RUNTIME_BUNDLE_SOURCE,
  RUNTIME_BUNDLE_SHA256,
} from '../src/isolation/runtime-bundle.generated.js';

afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
  delete (globalThis as Record<string, unknown>).window;
});

describe('P1a: srcdoc CSP seals the iframe', () => {
  it("defaults to default-src 'none' + connect-src 'none'", () => {
    const html = buildSrcDoc();
    expect(html).toContain(`default-src 'none'`);
    expect(html).toContain(`connect-src 'none'`);
    // script-src permits the inline bootstrap + eval (new Function for the
    // posted runtime source, WebAssembly.compile for the kernel) and
    // blob: workers — but NO remote scripts. Isolation comes from the
    // opaque-origin sandbox, not from eval-blocking.
    expect(html).toMatch(/script-src 'unsafe-inline' 'unsafe-eval'/);
    expect(html).toContain('worker-src blob:');
    expect(html).not.toMatch(/script-src[^;]*https?:/);
  });

  it('honors an explicit connect-src allowlist', () => {
    const html = buildSrcDoc(['https://registry.npmjs.org']);
    expect(html).toContain('connect-src https://registry.npmjs.org');
  });

  it('references no external URL — nothing to fetch at document load', () => {
    const html = buildSrcDoc();
    // The CSP meta itself never names hosts by default; beyond that the
    // document must not point anywhere (no src=, href=, import, url()).
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/\bsrc\s*=\s*["'][^"']/);
    expect(html).not.toMatch(/\bhref\s*=/);
  });
});

describe('P1a: packaged runtime bundle', () => {
  it('exists, is substantial, and hash-matches its recorded sha256', () => {
    expect(RUNTIME_BUNDLE_SOURCE.length).toBeGreaterThan(100_000);
    const actual = createHash('sha256')
      .update(RUNTIME_BUNDLE_SOURCE)
      .digest('hex');
    expect(actual).toBe(RUNTIME_BUNDLE_SHA256);
  });

  it('contains the entry contract markers', () => {
    // Fails loud without host-provided kernel bytes (never stub kernel):
    expect(RUNTIME_BUNDLE_SOURCE).toContain('__webcontainerWasmBytes');
    // Marks the realm so isolated-by-default boot() cannot recurse:
    expect(RUNTIME_BUNDLE_SOURCE).toContain('__wcInsideIsolatedRuntime');
    // Wires the RPC surface:
    expect(RUNTIME_BUNDLE_SOURCE).toContain('__webcontainerPort');
  });
});

/** Minimal DOM double for bootIsolatedIframe. */
function makeFakeDom() {
  const posted: Array<{ data: Record<string, unknown>; transfer: unknown[] }> = [];
  const iframe = {
    style: {} as Record<string, string>,
    srcdoc: '',
    attributes: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    },
    remove() {},
    contentWindow: {
      postMessage(data: Record<string, unknown>, _origin: string, transfer: unknown[] = []) {
        posted.push({ data, transfer });
        // Fake guest: complete the RPC negotiation on the transferred
        // port so bootIsolatedIframe's negotiate() resolves. The real
        // bundle is not executed here — Node has no iframe realm; the
        // bundle's own behavior is covered by the browser e2e (P1c).
        const port = transfer[0] as MessagePort | undefined;
        if (port) {
          port.onmessage = (e: MessageEvent) => {
            const d = e.data as { kind?: string };
            if (d?.kind === 'hello') port.postMessage({ kind: 'hello-ack' });
          };
        }
      },
    },
  };
  const winListeners: Array<(e: unknown) => void> = [];
  const win = {
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      if (t === 'message') winListeners.push(fn);
    },
    removeEventListener: () => {},
  };
  const doc = {
    createElement: () => iframe,
    body: {
      appendChild: () => {
        // Simulate the iframe bootstrap signalling readiness.
        queueMicrotask(() => {
          for (const fn of winListeners.slice()) {
            fn({ source: iframe.contentWindow, data: { kind: 'iframe-ready' } });
          }
        });
      },
    },
  };
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).window = win;
  return { iframe, posted };
}

describe('P1a: bootIsolatedIframe self-contained wiring', () => {
  it('posts the packaged bundle + wasm bytes with ZERO host fetches', async () => {
    const { iframe, posted } = makeFakeDom();
    const fetchCalls: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((...args: unknown[]) => {
      fetchCalls.push(args);
      throw new Error('unexpected fetch during isolated boot wiring');
    }) as typeof fetch;
    try {
      const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]); // \0asm header
      const handle = await bootIsolatedIframe({ wasmBytes: bytes, timeoutMs: 5000 });

      expect(iframe.attributes['sandbox']).toBe('allow-scripts');
      expect(iframe.srcdoc).toContain(`connect-src 'none'`);
      expect(posted).toHaveLength(1);
      expect(posted[0].data.kind).toBe('module');
      expect(posted[0].data.runtimeSource).toBe(RUNTIME_BUNDLE_SOURCE);
      expect(posted[0].data.wasmBytes).toBe(bytes);
      // Exactly one MessagePort transferred; the bytes are CLONED (not in
      // the transfer list) so the caller can reuse them for a second boot.
      expect(posted[0].transfer).toHaveLength(1);
      expect(fetchCalls).toHaveLength(0);
      handle.dispose();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('sandbox attribute never includes allow-same-origin (opaque origin)', async () => {
    const { iframe } = makeFakeDom();
    const handle = await bootIsolatedIframe({
      wasmBytes: new Uint8Array(4),
      extraSandbox: ['allow-downloads'],
      timeoutMs: 5000,
    });
    expect(iframe.attributes['sandbox']).toBe('allow-scripts allow-downloads');
    expect(iframe.attributes['sandbox']).not.toContain('allow-same-origin');
    handle.dispose();
  });
});
