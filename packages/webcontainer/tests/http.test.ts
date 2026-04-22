import { describe, it, expect, beforeEach } from 'vitest';
import { createHttpModule, getNetworkBridge, type IncomingHttpRequest } from '../worker/builtins/http.js';
import type { HandleTracker } from '../worker/node-runtime.js';

/**
 * Mock HandleTracker that counts active handles. We use this to verify
 * the runtime would stay alive while a server is listening.
 */
class MockTracker implements HandleTracker {
  handles = new Set<object>();
  addHandle(h: object) { this.handles.add(h); }
  removeHandle(h: object) { this.handles.delete(h); }
  getCwd() { return '/'; }
}

// Reset the global bridge between tests so port registrations don't leak
beforeEach(() => {
  const bridge = getNetworkBridge();
  for (const port of bridge.ports()) bridge.unregister(port);
});

describe('bridge.dispatch host-header synthesis', () => {
  it('synthesizes `host: localhost:<port>` when the SW drops the Host header', async () => {
    // Browsers forbid JS from reading/setting the Host header on
    // `fetch` requests, so the Service Worker's header-forward
    // never includes one. Vite's `allowedHosts` check reads
    // req.headers.host; undefined makes it respond:
    //   "Blocked request. This host (undefined) is not allowed."
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();
    let seenHost: string | undefined;
    const server = http.createServer((req: { headers: Record<string, string> }, res: { end: (s: string) => void }) => {
      seenHost = req.headers.host;
      res.end('ok');
    });
    server.listen(3099);

    await bridge.dispatch({
      id: 1,
      method: 'GET',
      url: 'http://localhost:3099/',
      headers: {}, // no host — simulates SW-forwarded request
      port: 3099,
    } as IncomingHttpRequest);

    expect(seenHost).toBe('localhost:3099');
    server.close();
  });

  it('does NOT overwrite a caller-supplied Host header', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();
    let seenHost: string | undefined;
    const server = http.createServer((req: { headers: Record<string, string> }, res: { end: (s: string) => void }) => {
      seenHost = req.headers.host;
      res.end('ok');
    });
    server.listen(3098);

    await bridge.dispatch({
      id: 2,
      method: 'GET',
      url: 'http://example.test:3098/',
      headers: { host: 'example.test:3098' },
      port: 3098,
    } as IncomingHttpRequest);

    expect(seenHost).toBe('example.test:3098');
    server.close();
  });
});

describe('http.createServer', () => {
  it('listen registers a handler on the bridge', () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((_req: unknown, res: { end: (s: string) => void }) => {
      res.end('hi');
    });
    server.listen(3000);

    expect(bridge.has(3000)).toBe(true);
    expect(tracker.handles.size).toBe(1);
  });

  it('close releases the handle and unregisters the port', () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer(() => {});
    server.listen(3001);
    expect(tracker.handles.size).toBe(1);

    server.close();
    expect(bridge.has(3001)).toBe(false);
    expect(tracker.handles.size).toBe(0);
  });

  it('listen emits "listening" event', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);

    const server = http.createServer(() => {});
    const listening = new Promise<void>((resolve) => {
      server.on('listening', () => resolve());
    });
    server.listen(3002);
    await listening;
  });

  it('listen callback fires asynchronously', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);

    let cbFired = false;
    const server = http.createServer(() => {});
    server.listen(3003, () => { cbFired = true; });

    // Callback is deferred to a microtask
    expect(cbFired).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(cbFired).toBe(true);
    server.close();
  });

  it('dispatches a request through the bridge to the handler', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((req: any, res: any) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`hello ${req.url}`);
    });
    server.listen(3010);

    const incoming: IncomingHttpRequest = {
      id: 1,
      method: 'GET',
      url: 'http://localhost:3010/world',
      headers: {},
      port: 3010,
    };

    const resp = await bridge.dispatch(incoming);
    expect(resp.status).toBe(200);
    expect(resp.headers['content-type']).toBe('text/plain');
    expect(new TextDecoder().decode(resp.body)).toBe('hello /world');

    server.close();
  });

  it('req.on("data"/"end") delivers the body', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((req: any, res: any) => {
      const chunks: Uint8Array[] = [];
      req.on('data', (chunk: Uint8Array) => chunks.push(chunk));
      req.on('end', () => {
        const total = chunks.reduce((a, c) => a + c.length, 0);
        const body = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { body.set(c, off); off += c.length; }
        const text = new TextDecoder().decode(body);
        res.writeHead(200);
        res.end(`echo:${text}`);
      });
    });
    server.listen(3011);

    const resp = await bridge.dispatch({
      id: 2,
      method: 'POST',
      url: 'http://localhost:3011/',
      headers: { 'content-type': 'text/plain' },
      body: new TextEncoder().encode('payload'),
      port: 3011,
    });

    expect(new TextDecoder().decode(resp.body)).toBe('echo:payload');
    server.close();
  });

  it('returns 502 when no server is listening on the port', async () => {
    const bridge = getNetworkBridge();
    const resp = await bridge.dispatch({
      id: 3,
      method: 'GET',
      url: 'http://localhost:9999/',
      headers: {},
      port: 9999,
    });
    expect(resp.status).toBe(502);
  });

  it('catches exceptions in the handler and returns 500', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer(() => {
      throw new Error('handler blew up');
    });
    server.listen(3012);

    const resp = await bridge.dispatch({
      id: 4,
      method: 'GET',
      url: 'http://localhost:3012/',
      headers: {},
      port: 3012,
    });
    expect(resp.status).toBe(500);
    expect(new TextDecoder().decode(resp.body)).toContain('handler blew up');
    server.close();
  });

  it('writeHead with status message and headers', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((_req: any, res: any) => {
      res.writeHead(201, 'Created', { 'x-custom': 'value' });
      res.end();
    });
    server.listen(3013);

    const resp = await bridge.dispatch({
      id: 5, method: 'POST', url: 'http://localhost:3013/', headers: {}, port: 3013,
    });
    expect(resp.status).toBe(201);
    expect(resp.statusText).toBe('Created');
    expect(resp.headers['x-custom']).toBe('value');
    server.close();
  });

  it('multiple write()s are concatenated before end()', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((_req: any, res: any) => {
      res.write('hello ');
      res.write('world');
      res.end('!');
    });
    server.listen(3014);

    const resp = await bridge.dispatch({
      id: 6, method: 'GET', url: 'http://localhost:3014/', headers: {}, port: 3014,
    });
    expect(new TextDecoder().decode(resp.body)).toBe('hello world!');
    server.close();
  });

  it('port collision: second listen emits EADDRINUSE error', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);

    const s1 = http.createServer(() => {});
    s1.listen(3015);

    const s2 = http.createServer(() => {});
    const errPromise = new Promise<Error>((resolve) => {
      s2.on('error', (err: unknown) => resolve(err as Error));
    });
    s2.listen(3015);
    const err = await errPromise;
    expect((err as Error & { code: string }).code).toBe('EADDRINUSE');

    s1.close();
  });

  it('server.on("request") attaches handler when constructor was empty', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer();
    server.on('request', (_req: any, res: any) => {
      res.writeHead(200);
      res.end('from-on');
    });
    server.listen(3016);

    const resp = await bridge.dispatch({
      id: 7, method: 'GET', url: 'http://localhost:3016/', headers: {}, port: 3016,
    });
    expect(new TextDecoder().decode(resp.body)).toBe('from-on');
    server.close();
  });

  it('server.address() returns port info when listening', () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);

    const server = http.createServer(() => {});
    expect(server.address()).toBeNull();
    server.listen(3017);
    expect(server.address()).toEqual({ port: 3017, address: '127.0.0.1', family: 'IPv4' });
    server.close();
    expect(server.address()).toBeNull();
  });

  it('response Uint8Array chunks work end-to-end', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer((_req: any, res: any) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(new Uint8Array([1, 2, 3, 4]));
    });
    server.listen(3018);

    const resp = await bridge.dispatch({
      id: 8, method: 'GET', url: 'http://localhost:3018/', headers: {}, port: 3018,
    });
    expect(Array.from(resp.body)).toEqual([1, 2, 3, 4]);
    server.close();
  });

  it('fires the `upgrade` event with a peer pair for ws handshake', async () => {
    const tracker = new MockTracker();
    const http = createHttpModule(tracker);
    const bridge = getNetworkBridge();

    const server = http.createServer(() => { /* unused */ });
    server.listen(3019);

    const serverReceivedOnServer: string[] = [];
    server.on('upgrade', (req: unknown, socket: {
      peer: {
        send: (d: string) => void;
        onMessage: (cb: (d: string | Uint8Array) => void) => void;
        onClose: (cb: () => void) => void;
      };
    }) => {
      // The simpler peer interface is still exposed as `socket.peer`
      // for callers that don't need the Socket/framed view.
      socket.peer.onMessage((d) => {
        const s = typeof d === 'string' ? d : new TextDecoder().decode(d);
        serverReceivedOnServer.push(s);
        socket.peer.send('echo:' + s);
      });
    });

    const clientPeer = bridge.dispatchUpgrade({
      id: 1,
      method: 'GET',
      url: '/hmr',
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
      port: 3019,
    });
    expect(clientPeer).not.toBeNull();
    if (!clientPeer) return;

    // Drive the round-trip: client sends "hi", server echoes back.
    const clientReceived: string[] = [];
    clientPeer.onMessage((d) => {
      const s = typeof d === 'string' ? d : new TextDecoder().decode(d);
      clientReceived.push(s);
    });
    // Wait a tick so the server's `on('upgrade')` handler has run
    // (dispatchUpgrade defers via queueMicrotask so callers can attach).
    await new Promise((r) => setTimeout(r, 0));
    clientPeer.send('hi');
    await new Promise((r) => setTimeout(r, 0));
    expect(serverReceivedOnServer).toEqual(['hi']);
    expect(clientReceived).toEqual(['echo:hi']);

    server.close();
  });
});
