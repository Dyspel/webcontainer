/**
 * Multi-tenant smoke test. The product pitch ("thin browser client +
 * heavy server") requires N concurrent containers per Node process; the
 * pre-refactor singleton check made N=2 throw on boot.
 *
 * Asserts:
 *   1. Two `bootNode()` calls succeed without throwing.
 *   2. Each container's `bridge` is a distinct NetworkBridge instance.
 *   3. fs operations on one container don't bleed into the other.
 *   4. Both containers can run a guest `http.createServer().listen(P)`
 *      with the SAME guest port number without colliding — because
 *      port handlers live on per-container bridges, not on the realm
 *      singleton.
 *
 * (4) is the hard one and the one that proves the refactor. Before, a
 * second `listen(5173)` in another tenant would silently fail the
 * `bridge.register()` and the inbound request would 502.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { bootNode, precompileNodeKernel, startNodePreviewServer } from '../src/node.js';
import type { WebContainer } from '../src/webcontainer.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe('multi-tenant Node containers', () => {
  it('two bootNode() in one process do not throw', async () => {
    const a = await bootNode();
    cleanups.push(() => a.teardown());
    const b = await bootNode();
    cleanups.push(() => b.teardown());
    expect(a).not.toBe(b);
  });

  it('each container exposes a distinct NetworkBridge', async () => {
    const a = await bootNode();
    cleanups.push(() => a.teardown());
    const b = await bootNode();
    cleanups.push(() => b.teardown());
    expect(a.bridge).toBeDefined();
    expect(b.bridge).toBeDefined();
    expect(a.bridge).not.toBe(b.bridge);
  });

  it('fs writes on one container are invisible to the other', async () => {
    const a = await bootNode();
    cleanups.push(() => a.teardown());
    const b = await bootNode();
    cleanups.push(() => b.teardown());
    await a.fs.writeFile('/a-only.txt', 'A');
    await b.fs.writeFile('/b-only.txt', 'B');
    // Each container has its own kernel VFS, so cross-reads must fail.
    await expect(b.fs.readFile('/a-only.txt')).rejects.toBeDefined();
    await expect(a.fs.readFile('/b-only.txt')).rejects.toBeDefined();
  });

  it('two containers can both bind guest port 5173 without colliding', async () => {
    const a = await bootNode();
    cleanups.push(() => a.teardown());
    const b = await bootNode();
    cleanups.push(() => b.teardown());

    // Use the preview server's `onReady` callback (which fires AFTER
    // the host TCP listener is bound and recorded in `listeners`)
    // rather than container.on('server-ready') (which fires as soon as
    // the GUEST registers, well before the host adapter has its own
    // socket up). Without this, the test races and finds `listeners`
    // empty.
    const aReady = new Promise<string>((resolve) => {
      var aPreviews = startNodePreviewServer(a, {
        host: '127.0.0.1',
        mapPort: () => 0,
        onReady: (_port, url) => resolve(url),
      });
      cleanups.push(() => aPreviews.close());
    });
    const bReady = new Promise<string>((resolve) => {
      var bPreviews = startNodePreviewServer(b, {
        host: '127.0.0.1',
        mapPort: () => 0,
        onReady: (_port, url) => resolve(url),
      });
      cleanups.push(() => bPreviews.close());
    });

    // Same guest port in both tenants. Pre-refactor, the second
    // `bridge.register(5173, ...)` would return false (port taken on
    // the shared singleton) and the listen() would resolve to a 502
    // when the host tried to dispatch.
    const guestPort = 5173;
    const script = (body: string) => `
      const http = require('http');
      http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(${JSON.stringify(body)} + ':' + req.url);
      }).listen(${guestPort}, () => process.stdout.write('LISTENING\\n'));
      setInterval(() => {}, 60_000);
    `;
    await a.spawn('node', ['-e', script('tenant-A')]);
    await b.spawn('node', ['-e', script('tenant-B')]);

    const [aUrl, bUrl] = await Promise.all([aReady, bReady]);
    expect(aUrl).not.toBe(bUrl);

    const [resA, resB] = await Promise.all([
      fetch(aUrl + 'hello'),
      fetch(bUrl + 'hello'),
    ]);
    const [bodyA, bodyB] = await Promise.all([resA.text(), resB.text()]);
    expect(bodyA).toBe('tenant-A:/hello');
    expect(bodyB).toBe('tenant-B:/hello');
  }, 20_000);
});
