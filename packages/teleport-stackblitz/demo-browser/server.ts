/**
 * Self-contained browser-demo runner.
 *
 * Starts:
 *   1. The real @dyspel/teleport-server on `--teleport-port` (default 8788).
 *   2. An HTTP server on `--ui-port` (default 8787) serving:
 *        - GET /          → demo HTML page with COOP/COEP headers (required
 *                           by @webcontainer/api).
 *        - GET /app.js    → the demo client bundle (esbuild-bundled at
 *                           startup; rebuilt on each request in dev).
 *
 * Open http://localhost:8787 in Chrome. The page boots WebContainer,
 * instruments it, connects a client to the teleport-server, and lets
 * you drive mutations from the UI.
 */

import * as http from 'node:http';
import * as net from 'node:net';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { build } from 'esbuild';
import { startServer } from '../../../teleport-server/src/server.js';

/** Templates the demo can preload into a client container. Keyed by a
 *  short slug exposed at `/template/<slug>/dump`. Resolves the host
 *  path eagerly so we can validate at startup. */
const TEMPLATES: Record<string, { root: string; skip: RegExp[] }> = {
  redswan: {
    root: path.join(os.homedir(), 'Desktop', 'Templates', 'redswan-project'),
    // Skip heavy / non-essential files so the demo loads in a few hundred ms.
    skip: [/(^|\/)node_modules(\/|$)/, /package-lock\.json$/, /screenshot.*\.png$/, /\.git(\/|$)/],
  },
};

const args = process.argv.slice(2);
function arg(name: string, def: string): string {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}

const teleportPort = Number(arg('teleport-port', '8788'));
const uiPort = Number(arg('ui-port', '8787'));
const dataDir = arg('data-dir', path.join(os.tmpdir(), `teleport-demo-${Date.now()}`));

const DEMO_DIR = path.dirname(new URL(import.meta.url).pathname);

async function bundleApp(): Promise<string> {
  const result = await build({
    entryPoints: [path.join(DEMO_DIR, 'app.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    sourcemap: 'inline',
    write: false,
    logLevel: 'warning',
    // Stub out Node built-ins + worker-only deps that get pulled in by
    // @dyspel/webcontainer's transitive imports. The main-thread boot
    // path doesn't actually execute these (they live in worker/
    // builtins), but esbuild follows the import graph statically.
    alias: {
      crypto: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:crypto': path.join(DEMO_DIR, 'shim-empty.js'),
      path: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:path': path.join(DEMO_DIR, 'shim-empty.js'),
      fs: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:fs': path.join(DEMO_DIR, 'shim-empty.js'),
      os: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:os': path.join(DEMO_DIR, 'shim-empty.js'),
      stream: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:stream': path.join(DEMO_DIR, 'shim-empty.js'),
      buffer: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:buffer': path.join(DEMO_DIR, 'shim-empty.js'),
      events: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:events': path.join(DEMO_DIR, 'shim-empty.js'),
      util: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:util': path.join(DEMO_DIR, 'shim-empty.js'),
      url: path.join(DEMO_DIR, 'shim-empty.js'),
      'node:url': path.join(DEMO_DIR, 'shim-empty.js'),
      'isomorphic-git': path.join(DEMO_DIR, 'shim-empty.js'),
      'isomorphic-git/http/web': path.join(DEMO_DIR, 'shim-empty.js'),
    },
  });
  if (!result.outputFiles?.length) throw new Error('esbuild produced no output');
  return result.outputFiles[0].text;
}

async function main() {
  console.log(`[demo] data dir: ${dataDir}`);
  await fsp.mkdir(dataDir, { recursive: true });

  const tele = await startServer({
    port: teleportPort,
    host: '127.0.0.1',
    dataDir,
    heartbeatIntervalMs: 30_000,
    heartbeatTimeoutMs: 60_000,
  });
  const teleAddr = tele.http.address();
  if (!teleAddr || typeof teleAddr === 'string') throw new Error('no teleport addr');
  console.log(`[demo] teleport-server  http://127.0.0.1:${teleAddr.port}`);

  const html = await fsp.readFile(path.join(DEMO_DIR, 'index.html'), 'utf-8');

  const teleHost = '127.0.0.1';
  const telePort = teleAddr.port;

  const ui = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? '/';
    const url = rawUrl.split('?')[0];

    // Reverse-proxy /v1/* to the teleport-server. Required because the
    // page is COEP-isolated (@webcontainer/api requires it), which
    // blocks cross-origin fetches without CORP headers. Routing through
    // the same origin sidesteps the entire issue.
    if (url.startsWith('/v1/')) {
      proxyHttp(req, res, teleHost, telePort);
      return;
    }

    // Template dump endpoint: GET /template/<slug>/dump → JSON tree.
    const tmplMatch = /^\/template\/([a-z0-9_-]+)\/dump$/.exec(url);
    if (req.method === 'GET' && tmplMatch) {
      const tpl = TEMPLATES[tmplMatch[1]];
      if (!tpl) {
        res.statusCode = 404;
        res.end('unknown template');
        return;
      }
      try {
        const files = await dumpTemplate(tpl.root, tpl.skip);
        res.setHeader('content-type', 'application/json');
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.statusCode = 200;
        res.end(JSON.stringify({ root: tpl.root, files }));
      } catch (err) {
        res.statusCode = 500;
        res.end(`template error: ${(err as Error).message}`);
      }
      return;
    }

    if (url === '/' || url === '/index.html') {
      res.setHeader('cross-origin-opener-policy', 'same-origin');
      res.setHeader('cross-origin-embedder-policy', 'require-corp');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(html);
      return;
    }
    // Serve our kernel's Service Worker at root scope. Required for the
    // mirror's @dyspel/webcontainer to intercept dev-server preview
    // requests and route them to the in-WASM Vite. Must be at `/` and
    // carry `Service-Worker-Allowed: /` so the kernel can register it
    // with root scope.
    if (url === '/service-worker.js') {
      const abs = path.join(DEMO_DIR, '..', '..', 'webcontainer', 'dist', 'sw', 'service-worker.js');
      try {
        const bytes = await fsp.readFile(abs);
        res.setHeader('content-type', 'application/javascript; charset=utf-8');
        res.setHeader('service-worker-allowed', '/');
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.statusCode = 200;
        res.end(bytes);
      } catch {
        res.statusCode = 404;
        res.end('sw not found — build @dyspel/webcontainer first');
      }
      return;
    }

    // Serve @dyspel/webcontainer's dist tree + wasm under /pkg/ so the
    // mirror tab can load it as native ESM rather than bundling via
    // esbuild. With native ESM, the kernel's internal worker/SW wiring
    // resolves URLs the way playground.html does (which is known to
    // work), avoiding the broken port-tracking we saw when bundled.
    //
    //   /pkg/dist/src/index.js  →  packages/webcontainer/dist/src/index.js
    //   /pkg/wasm/...           →  packages/webcontainer/wasm/...
    //
    // Inside dist/src/index.js, `new URL('../../wasm/x', import.meta.url)`
    // resolves to /pkg/wasm/x — same shape as the source-tree relative.
    if (url.startsWith('/pkg/')) {
      const rel = url.replace(/^\/pkg\//, '');
      if (rel.includes('..')) {
        res.statusCode = 400;
        res.end('bad path');
        return;
      }
      const abs = path.join(DEMO_DIR, '..', '..', 'webcontainer', rel);
      try {
        const bytes = await fsp.readFile(abs);
        const ct = abs.endsWith('.wasm')
          ? 'application/wasm'
          : abs.endsWith('.json')
          ? 'application/json'
          : abs.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'application/octet-stream';
        res.setHeader('content-type', ct);
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.statusCode = 200;
        res.end(bytes);
      } catch {
        res.statusCode = 404;
        res.end('not found');
      }
      return;
    }

    // Serve our kernel's WASM blob + glue at /wasm/*. The kernel-bridge
    // loads these via `new URL('../../wasm/webcontainer_kernel*', import.meta.url)`
    // — after esbuild bundles the demo, import.meta.url resolves at /app.js,
    // so the kernel asks for /wasm/* on this same origin.
    if (url.startsWith('/wasm/')) {
      const file = url.replace(/^\/wasm\//, '');
      if (!/^[a-zA-Z0-9_.-]+$/.test(file)) {
        res.statusCode = 400;
        res.end('bad path');
        return;
      }
      const abs = path.join(DEMO_DIR, '..', '..', 'webcontainer', 'wasm', file);
      try {
        const bytes = await fsp.readFile(abs);
        const ct = file.endsWith('.wasm')
          ? 'application/wasm'
          : file.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'application/octet-stream';
        res.setHeader('content-type', ct);
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.statusCode = 200;
        res.end(bytes);
      } catch {
        res.statusCode = 404;
        res.end('not found');
      }
      return;
    }

    // Pre-bundle our kernel as a self-contained ESM module, served at
    // /lib/dyspel-webcontainer.js. The mirror tab dynamic-imports it.
    // Bundling-as-library (not as part of app.js) keeps the kernel's
    // module graph isolated from StackBlitz, avoids client-tab paying
    // its weight, and gives us a stable import.meta.url at /lib/... so
    // `new URL('../../wasm/x', import.meta.url)` → /wasm/x as expected.
    if (url === '/lib/dyspel-webcontainer.js') {
      try {
        const result = await build({
          entryPoints: [
            path.join(DEMO_DIR, '..', '..', 'webcontainer', 'dist', 'src', 'index.js'),
          ],
          bundle: true,
          format: 'esm',
          target: 'es2022',
          platform: 'browser',
          sourcemap: 'inline',
          write: false,
          logLevel: 'warning',
          alias: {
            crypto: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:crypto': path.join(DEMO_DIR, 'shim-empty.js'),
            path: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:path': path.join(DEMO_DIR, 'shim-empty.js'),
            fs: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:fs': path.join(DEMO_DIR, 'shim-empty.js'),
            os: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:os': path.join(DEMO_DIR, 'shim-empty.js'),
            stream: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:stream': path.join(DEMO_DIR, 'shim-empty.js'),
            buffer: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:buffer': path.join(DEMO_DIR, 'shim-empty.js'),
            events: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:events': path.join(DEMO_DIR, 'shim-empty.js'),
            util: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:util': path.join(DEMO_DIR, 'shim-empty.js'),
            url: path.join(DEMO_DIR, 'shim-empty.js'),
            'node:url': path.join(DEMO_DIR, 'shim-empty.js'),
            'isomorphic-git': path.join(DEMO_DIR, 'shim-empty.js'),
            'isomorphic-git/http/web': path.join(DEMO_DIR, 'shim-empty.js'),
          },
        });
        if (!result.outputFiles?.length) throw new Error('no output');
        res.setHeader('content-type', 'application/javascript; charset=utf-8');
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.statusCode = 200;
        res.end(result.outputFiles[0].text);
      } catch (err) {
        res.statusCode = 500;
        res.end(`kernel bundle failed: ${(err as Error).message}`);
      }
      return;
    }

    // Serve packages/webcontainer/node_modules/* at /node_modules/*.
    // Our kernel fetches things like esbuild-wasm at runtime via this
    // path (the playground.html flow gets this from Vite's auto
    // node_modules serving).
    if (url.startsWith('/node_modules/')) {
      const rel = url.replace(/^\/node_modules\//, '');
      if (rel.includes('..')) {
        res.statusCode = 400;
        res.end('bad path');
        return;
      }
      const abs = path.join(DEMO_DIR, '..', '..', 'webcontainer', 'node_modules', rel);
      try {
        const bytes = await fsp.readFile(abs);
        const ct = abs.endsWith('.wasm')
          ? 'application/wasm'
          : abs.endsWith('.json')
          ? 'application/json'
          : abs.endsWith('.js') || abs.endsWith('.mjs') || abs.endsWith('.cjs')
          ? 'application/javascript; charset=utf-8'
          : abs.endsWith('.css')
          ? 'text/css'
          : 'application/octet-stream';
        res.setHeader('content-type', ct);
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('cross-origin-embedder-policy', 'require-corp');
        res.statusCode = 200;
        res.end(bytes);
      } catch {
        res.statusCode = 404;
        res.end('not found');
      }
      return;
    }

    if (url === '/app.js') {
      try {
        const js = await bundleApp();
        res.setHeader('cross-origin-resource-policy', 'cross-origin');
        res.setHeader('content-type', 'application/javascript; charset=utf-8');
        res.statusCode = 200;
        res.end(js);
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain');
        res.end(`bundle error: ${(err as Error).message}\n${(err as Error).stack ?? ''}`);
      }
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  // Reverse-proxy WebSocket upgrades on /v1/* paths to the teleport-server.
  ui.on('upgrade', (req, clientSocket, head) => {
    if (!(req.url ?? '').startsWith('/v1/')) {
      clientSocket.destroy();
      return;
    }
    const upstream = net.createConnection({ host: teleHost, port: telePort }, () => {
      // Replay the request line + headers verbatim into the upstream socket,
      // followed by any head buffer Node already consumed.
      const lines: string[] = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    const cleanup = () => {
      try {
        clientSocket.destroy();
      } catch {}
      try {
        upstream.destroy();
      } catch {}
    };
    upstream.on('error', cleanup);
    clientSocket.on('error', cleanup);
  });
  ui.listen(uiPort, '127.0.0.1', () => {
    console.log(`[demo] ui              http://127.0.0.1:${uiPort}`);
    console.log(`[demo] open in Chrome and watch the teleport state poll`);
  });

  const shutdown = async () => {
    console.log('\n[demo] shutting down');
    ui.close();
    await tele.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** Walk a host directory and return a flat list of { path, encoding, data }. */
async function dumpTemplate(
  rootDir: string,
  skip: RegExp[],
): Promise<Array<{ path: string; encoding: 'utf8' | 'base64'; data: string; size: number }>> {
  const out: Array<{ path: string; encoding: 'utf8' | 'base64'; data: string; size: number }> = [];

  async function walk(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const rel = '/' + path.relative(rootDir, abs);
      if (skip.some((re) => re.test(rel))) continue;
      if (ent.isDirectory()) {
        await walk(abs);
      } else if (ent.isFile()) {
        const buf = await fsp.readFile(abs);
        // Try UTF-8 fidelity check; fall back to base64 for binary.
        let asUtf8: string | null = null;
        try {
          const dec = new TextDecoder('utf-8', { fatal: true });
          asUtf8 = dec.decode(buf);
        } catch {
          asUtf8 = null;
        }
        if (asUtf8 !== null) {
          out.push({ path: rel, encoding: 'utf8', data: asUtf8, size: buf.byteLength });
        } else {
          out.push({ path: rel, encoding: 'base64', data: buf.toString('base64'), size: buf.byteLength });
        }
      }
    }
  }

  await walk(rootDir);
  return out;
}

/** Forward an HTTP request to upstream and stream the response back. */
function proxyHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  host: string,
  port: number,
): void {
  const headers = { ...req.headers, host: `${host}:${port}` };
  const upstream = http.request(
    {
      host,
      port,
      path: req.url,
      method: req.method,
      headers,
    },
    (upRes) => {
      res.statusCode = upRes.statusCode ?? 502;
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (typeof v === 'string' || Array.isArray(v)) res.setHeader(k, v);
      }
      upRes.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    res.statusCode = 502;
    res.setHeader('content-type', 'text/plain');
    res.end(`upstream error: ${(err as Error).message}`);
  });
  req.pipe(upstream);
}

main().catch((err) => {
  console.error('[demo] fatal:', err);
  process.exit(1);
});
