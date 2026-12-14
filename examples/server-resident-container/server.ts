/**
 * Server-resident WebContainer demo — host side.
 *
 * Boots:
 *   1. A NodeRpcServer that accepts WS connections from browser tabs
 *      and gives each its own server-resident WebContainer.
 *   2. A static HTTP server that serves `index.html` (the thin browser
 *      client) and a bundled `app.js` that drives the RPC connection.
 *
 * Run with: `tsx server.ts` (or `node --import tsx server.ts`).
 *
 * Then open http://localhost:<UI_PORT> in Chrome and click "boot
 * remote container". The WASM kernel runs HERE; the browser only
 * speaks the wire protocol.
 */
import * as http from 'node:http';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { startNodeRpcServer, startNodePreviewServer } from '@dyspel/webcontainer/node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const UI_PORT = Number(process.env.UI_PORT ?? '8901');
const RPC_PORT = Number(process.env.RPC_PORT ?? '8902');

async function bundleApp(): Promise<string> {
  const result = await build({
    entryPoints: [path.join(__dirname, 'app.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    write: false,
    sourcemap: 'inline',
    logLevel: 'warning',
  });
  return result.outputFiles[0].text;
}

async function main(): Promise<void> {
  console.log('[server-resident-demo] starting…');

  const rpc = await startNodeRpcServer({
    port: RPC_PORT,
    // 0.0.0.0 because the browser will reach us by hostname — the
    // demo expects to run with the UI and RPC on the same box (no
    // CORS concern; WS isn't subject to same-origin), but the RPC
    // listener must accept the inbound from the loopback the browser
    // resolves localhost to.
    host: '0.0.0.0',
    // Per-session: stand up a host-side preview transport so the
    // guest's `http.createServer().listen(5173)` becomes reachable
    // from the browser. Random host TCP port (mapPort:() => 0); the
    // mapHostUrl callback tells the wire's `server-ready` event which
    // URL to deliver to the thin client so it can iframe the preview
    // without guessing the port.
    onContainerReady: (container) => {
      const previews = startNodePreviewServer(container, {
        host: '0.0.0.0',
        mapPort: () => 0,
        onReady: (port, url) => {
          console.log(`[server-resident-demo] preview live: guest:${port} → ${url}`);
        },
      });
      return {
        dispose: () => { void previews.close(); },
        mapHostUrl: (guestPort: number) => previews.listeners.get(guestPort)?.url,
      };
    },
  });
  console.log(`[server-resident-demo] RPC at ws://localhost:${rpc.port}`);

  let appJs = await bundleApp();
  // Lightweight refresh: rebuild on each request in dev so editing
  // app.ts doesn't require a server restart. Cheap enough (~10ms).
  const dev = process.env.NODE_ENV !== 'production';

  const ui = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = await fsp.readFile(path.join(__dirname, 'index.html'), 'utf-8');
        // Replace the quoted placeholder, not the first mention of it: the
        // page also names `__RPC_URL__` in a comment above the assignment.
        const withConfig = html.replace(
          '"__RPC_URL__"',
          JSON.stringify(`ws://${req.headers.host?.split(':')[0] ?? 'localhost'}:${rpc.port}/`),
        );
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(withConfig);
        return;
      }
      if (url.pathname === '/app.js') {
        if (dev) appJs = await bundleApp();
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(appJs);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  await new Promise<void>((resolve) => ui.listen(UI_PORT, resolve));
  console.log(`[server-resident-demo] UI  at http://localhost:${UI_PORT}`);
  console.log('');
  console.log('Open the URL in Chrome. The browser will boot a server-resident');
  console.log('WebContainer via WS — no WASM kernel in the tab.');
}

main().catch((err) => {
  console.error('[server-resident-demo] fatal:', err);
  process.exit(1);
});
