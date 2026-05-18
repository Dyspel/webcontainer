/**
 * Phase 2: prove the Node-side `http.Server` transport routes real
 * inbound traffic through `NetworkBridge.dispatch()` back into a guest
 * `http.createServer().listen()`.
 *
 * Test path:
 *   1. Boot a real-WASM container via `bootNode()`.
 *   2. Start the Node preview server, asking for ephemeral host ports.
 *   3. From inside the container, run `http.createServer().listen(P)`
 *      via `container.spawn('node', ['-e', …])`.
 *   4. Wait for the preview server to announce a host URL for port P.
 *   5. `fetch()` that URL from the host realm; assert the guest
 *      handler ran and returned its body verbatim.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { startNodePreviewServer } from '../src/node-preview-server.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe('startNodePreviewServer', () => {
  it('routes a host HTTP request through to a guest http.Server', async () => {
    const container = await bootNode();
    const previews = startNodePreviewServer(container, {
      // Bind on loopback only and let the OS pick a free port — keeps
      // tests independent of whatever else is running on the box.
      host: '127.0.0.1',
      mapPort: () => 0,
    });
    try {
      const ready = new Promise<string>((resolve) => {
        container.on('server-ready', (port, url) => {
          // We don't use `url` here — that's the guest-visible URL.
          // The preview server records its own host URL on `listeners`.
          // We wait for `server-ready` only as the synchronization
          // signal that the bridge knows about port `port`.
          const info = previews.listeners.get(port);
          if (info) resolve(info.url);
          else {
            // The bridge fired onPortReady before the host listener
            // finished binding. Poll a tick later.
            setImmediate(() => {
              const i = previews.listeners.get(port);
              if (i) resolve(i.url);
            });
          }
        });
      });

      // Guest-side script: bind a trivial responder on a random
      // high port and exit only after the host has finished. We
      // use a port the host won't already have (>30000) to dodge
      // collisions in CI.
      const guestPort = 30100 + Math.floor(Math.random() * 1000);
      const script = `
        const http = require('http');
        const server = http.createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('hello-from-guest:' + req.url);
        });
        server.listen(${guestPort}, () => {
          process.stdout.write('LISTENING\\n');
        });
        // Keep alive — the test kills it via container.teardown().
        setInterval(() => {}, 60000);
      `;

      const proc = await container.spawn('node', ['-e', script]);
      // Discard the guest's stdout — we just need the process to
      // stay alive while we hit the listener from the outside.
      const reader = proc.output.getReader();
      void (async () => {
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch { /* container.teardown() ends the stream */ }
      })();

      const hostUrl = await Promise.race([
        ready,
        new Promise<string>((_, rej) =>
          setTimeout(() => rej(new Error('timeout waiting for server-ready')), 10_000)
        ),
      ]);

      // The host URL ends with '/', so we append a path-with-marker so
      // we can verify the URL the guest handler sees was stripped of
      // any host prefix and equals the in-guest request path.
      const probeUrl = hostUrl + 'hello?phase=2';
      const res = await fetch(probeUrl);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toBe('hello-from-guest:/hello?phase=2');
    } finally {
      await previews.close();
      container.teardown();
    }
  }, 30_000);
});
