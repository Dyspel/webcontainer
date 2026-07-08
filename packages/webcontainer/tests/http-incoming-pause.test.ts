/**
 * Regression lock (B13): IncomingMessage.pause() must exist and defer the
 * body until resume() (Node Readable flow control). @sveltejs/kit's POST-body
 * handling calls req.pause(); without it, form actions crashed with
 * "req.pause is not a function" (HTTP 500).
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
  const b = getNetworkBridge();
  for (const p of b.ports()) b.unregister(p);
});

describe('IncomingMessage.pause()/resume() flow control (B13)', () => {
  it('req.pause() exists and defers the POST body until resume() (no data lost)', async () => {
    const http = createHttpModule(new MockTracker());
    const bridge = getNetworkBridge();
    let pauseType = 'undefined';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = http.createServer((req: any, res: any) => {
      pauseType = typeof req.pause;
      req.pause();                 // must be a function; defers 'data'
      let body = '';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      req.on('data', (c: any) => { body += typeof c === 'string' ? c : new TextDecoder().decode(c); });
      req.on('end', () => { res.end('ECHO:' + body); });
      setTimeout(() => { req.resume(); }, 10);  // flush the deferred body
    });
    server.listen(3211);

    const body = new TextEncoder().encode('name=World&x=1');
    const resp = await bridge.dispatch({
      id: 1, method: 'POST', url: 'http://localhost:3211/act',
      headers: { host: 'localhost:3211', 'content-type': 'application/x-www-form-urlencoded' },
      body, port: 3211,
    } as unknown as IncomingHttpRequest);
    server.close();

    expect(pauseType).toBe('function');            // was 'undefined' (RED)
    expect(resp.status).toBe(200);
    expect(new TextDecoder().decode(resp.body)).toBe('ECHO:name=World&x=1');
  });
});
