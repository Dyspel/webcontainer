/**
 * IncomingMessage flow semantics: attaching a 'data' listener starts
 * the flow; attaching an 'end' listener does NOT (Node contract).
 *
 * Next.js's dev pipeline registers passive 'end' listeners (request
 * tracking) before the API handler runs. Pre-fix, ANY data/end
 * listener attach drained the buffered body immediately, so by the
 * time next/dist/compiled/raw-body attached its own listeners the
 * stream had already ended — its promise never settled and every
 * /api/* request died in the 35s idle-bailout (503; an infinite hang
 * before that guard existed).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createHttpModule, getNetworkBridge, type IncomingHttpRequest } from '../worker/builtins/http.js';
import type { HandleTracker } from '../worker/node-runtime.js';

class MockTracker implements HandleTracker {
  handles = new Set<object>();
  addHandle(h: object) { this.handles.add(h); }
  removeHandle(h: object) { this.handles.delete(h); }
  getCwd() { return '/'; }
}

beforeEach(() => {
  const bridge = getNetworkBridge();
  for (const port of bridge.ports()) bridge.unregister(port);
});

/**
 * The exact listener shape raw-body's readStream uses: attach
 * data/end/error, resolve on end. No resume(), no pipe().
 */
function rawBodyPattern(req: { on: (e: string, l: (...a: unknown[]) => void) => void }): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (c) => chunks.push(c as Uint8Array));
    req.on('end', () => resolve(chunks.map((c) => new TextDecoder().decode(c)).join('')));
    req.on('error', (e) => reject(e));
  });
}

describe('IncomingMessage flow-mode semantics', () => {
  it('a passive end listener attached BEFORE the consumer must not drain the stream', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker) as {
      createServer: (h: (req: unknown, res: { end: (s: string) => void }) => void) => {
        listen: (p: number) => void; close: () => void;
      };
    };
    const bridge = getNetworkBridge();
    let got: string | undefined;
    const server = http.createServer((req, res) => {
      // Earlier pipeline stage: passive request tracking.
      (req as { on: (e: string, l: () => void) => void }).on('end', () => {});
      // Consumer attaches a macrotask later (as Next's API resolver does).
      setTimeout(() => {
        rawBodyPattern(req as Parameters<typeof rawBodyPattern>[0])
          .then((body) => { got = body; res.end('ok'); });
      }, 15);
    });
    server.listen(3121);
    await bridge.dispatch({
      id: 1, method: 'POST', url: 'http://localhost:3121/api/x',
      headers: {}, port: 3121, body: new TextEncoder().encode('{"a":1}'),
    } as IncomingHttpRequest);
    expect(got).toBe('{"a":1}');
    server.close();
  });

  it('the plain raw-body pattern still receives body + end', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker) as {
      createServer: (h: (req: unknown, res: { end: (s: string) => void }) => void) => {
        listen: (p: number) => void; close: () => void;
      };
    };
    const bridge = getNetworkBridge();
    let got: string | undefined;
    const server = http.createServer((req, res) => {
      rawBodyPattern(req as Parameters<typeof rawBodyPattern>[0])
        .then((body) => { got = body; res.end('ok'); });
    });
    server.listen(3122);
    await bridge.dispatch({
      id: 2, method: 'GET', url: 'http://localhost:3122/',
      headers: {}, port: 3122,
    } as IncomingHttpRequest);
    expect(got).toBe('');
    server.close();
  });

  it('resume() still starts the flow for end-only consumers', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker) as {
      createServer: (h: (req: unknown, res: { end: (s: string) => void }) => void) => {
        listen: (p: number) => void; close: () => void;
      };
    };
    const bridge = getNetworkBridge();
    let ended = false;
    const server = http.createServer((req, res) => {
      const r = req as { on: (e: string, l: () => void) => void; resume: () => void };
      r.on('end', () => { ended = true; res.end('ok'); });
      r.resume();
    });
    server.listen(3123);
    await bridge.dispatch({
      id: 3, method: 'GET', url: 'http://localhost:3123/',
      headers: {}, port: 3123,
    } as IncomingHttpRequest);
    expect(ended).toBe(true);
    server.close();
  });
});
