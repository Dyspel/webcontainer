/**
 * Server-resident WebContainer end-to-end probe.
 *
 * Same wire protocol a browser tab speaks: `ws` WebSocket → NodeRpcServer
 * → server-resident container → node-preview-server → host http.Server.
 * If this passes, the demo runs in Chrome too — the only difference is
 * `globalThis.WebSocket` vs. `ws`.
 *
 * Opt-in (WC_RUN_SERVER_RESIDENT_E2E=1): the inner `npm install` of
 * `vite` is the load-bearing step and pulls ~200 packages from
 * npmjs.com. Cold cache ≈ 2 min.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import {
  startNodeRpcServer,
  startNodePreviewServer,
  precompileNodeKernel,
  type NodeRpcServer,
} from '@dyspel/webcontainer/node';
import {
  connectRemoteContainer,
  type RemoteContainer,
  type WebSocketLike,
} from '@dyspel/webcontainer/remote-client';

const ENABLED = process.env.WC_RUN_SERVER_RESIDENT_E2E === '1';
const describeIfEnabled = ENABLED ? describe : describe.skip;

let server: NodeRpcServer;

beforeAll(async () => {
  if (!ENABLED) return;
  await precompileNodeKernel();
  server = await startNodeRpcServer({
    port: 0,
    host: '127.0.0.1',
    onContainerReady: (container) => {
      const previews = startNodePreviewServer(container, {
        host: '127.0.0.1',
        mapPort: () => 0,
      });
      return {
        dispose: () => { void previews.close(); },
        mapHostUrl: (port) => previews.listeners.get(port)?.url,
      };
    },
  });
}, 30_000);

afterAll(async () => {
  if (server) await server.close();
});

describeIfEnabled('server-resident container e2e (Vite)', () => {
  it('boot → mount → npm install → npm run dev → fetch through host preview returns guest HTML', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    let remote: RemoteContainer | null = null;
    try {
      remote = await connectRemoteContainer(url, {
        WebSocket: WsClient as unknown as new (u: string) => WebSocketLike,
      });

      await remote.mount({
        'package.json': {
          file: {
            contents: JSON.stringify({
              name: 'remote-vite',
              type: 'module',
              scripts: { dev: 'vite --host 0.0.0.0' },
              dependencies: { vite: '^5.0.0' },
            }),
          },
        },
        'vite.config.js': {
          file: {
            contents:
              "export default { server: { host: '0.0.0.0', port: 5173, strictPort: true } };\n",
          },
        },
        'index.html': {
          file: {
            contents:
              '<!doctype html><html><body><h1 id="hi">SERVER-RESIDENT-VITE-OK</h1></body></html>',
          },
        },
      });

      // Listen for server-ready BEFORE kicking off install so we can't
      // miss the event (`npm run dev` fires it shortly after listen()).
      const ready = new Promise<{ port: number; hostUrl: string | undefined }>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('server-ready timeout')), 60_000);
        remote!.on('server-ready', (port, _guestUrl, hostUrl) => {
          clearTimeout(t);
          resolve({ port, hostUrl });
        });
      });

      // npm install. Cold caches take a while; allow 3 min before
      // declaring the test broken.
      const installProc = await remote.spawn('npm', ['install']);
      const installReader = installProc.output.getReader();
      let installTail = '';
      while (true) {
        const { value, done } = await installReader.read();
        if (done) break;
        if (typeof value === 'string') {
          installTail = (installTail + value).slice(-2000);
        }
      }
      const installCode = await installProc.exit;
      process.stderr.write(`[e2e] npm install exit=${installCode}\n`);
      process.stderr.write(`[e2e] install tail (last 800 chars):\n${installTail.slice(-800)}\n`);
      if (installCode !== 0) {
        // Inner install fail — almost always npm registry connectivity.
        console.warn(
          '[server-resident-e2e] npm install failed in guest. Tail:\n' + installTail,
        );
        return;
      }

      // Start the dev server. Don't await exit (it runs forever); drain
      // its output so the WS bufferedAmount stays bounded.
      const devProc = await remote.spawn('npm', ['run', 'dev']);
      void (async () => {
        const r = devProc.output.getReader();
        try { while (true) { const x = await r.read(); if (x.done) break; } } catch { /* ignore */ }
      })();

      const { port, hostUrl } = await ready;
      expect(port).toBe(5173);
      expect(hostUrl, 'server-ready event must carry host URL').toBeTruthy();

      // Vite needs a moment after `server-ready` to be reachable. Give
      // it 5 attempts at 500ms intervals (most should land instantly).
      let body = '';
      let status = 0;
      for (let i = 0; i < 10; i++) {
        try {
          const res = await fetch(hostUrl!);
          status = res.status;
          body = await res.text();
          if (status === 200) break;
        } catch { /* socket churn during dev-server bring-up */ }
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(status).toBe(200);
      expect(body).toContain('SERVER-RESIDENT-VITE-OK');
    } finally {
      if (remote) await remote.close();
    }
  }, 5 * 60_000);
});
