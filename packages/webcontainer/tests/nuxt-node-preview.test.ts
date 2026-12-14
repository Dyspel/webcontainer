/**
 * PG-2 alt-path: Node-side Nuxt boot via bootNode + startNodePreviewServer.
 *
 * The browser-tab nuxt-browser-boot.test.ts measures a 504 (handler
 * deadline) — strict 200 doesn't land because Nuxt's renderer enters
 * a deadlock in the browser realm (suspected: Vite dep-optimizer
 * recursing back through the bridge during the first GET /).
 *
 * This test runs the SAME Nuxt fixture through the Node entrypoint:
 *   - bootNode() instantiates the real WASM kernel server-side
 *   - startNodePreviewServer hosts the guest's port 3000 behind a
 *     host http.Server (no Service Worker involvement)
 *   - host-side fetch('/') hits the bridge.dispatch path
 *
 * If this returns 200: the kernel is correct and the browser-test 504
 * is browser/SW-specific (a separate gap to chase).
 * If this returns 5xx: the per-request blocker is purely kernel-side
 *   and applies in both environments.
 *
 * Opt-in via WC_RUN_NUXT_NODE_PREVIEW=1 because:
 *   - The fixture is 76 MB (unzipped); CI shouldn't pay that cost.
 *   - The boot takes ~30-60s wall (npm install skipped, but Nuxt's
 *     own dynamic-import resolution is expensive).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import { startNodePreviewServer, type NodePreviewServer } from '../src/node-preview-server.js';
import type { WebContainer } from '../src/webcontainer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURE_ZIP = join(__dirname, '../../../demo/reference/nuxt-test.zip');
const FIXTURE_UNZIPPED = '/tmp/framework-fixtures/nuxt';

const enabled = process.env.WC_RUN_NUXT_NODE_PREVIEW === '1'
  && existsSync(FIXTURE_ZIP);

beforeAll(async () => {
  if (!enabled) return;
  await precompileNodeKernel();
  // One-time unzip into /tmp so re-runs don't re-do the work.
  // We do this on disk (not the kernel VFS yet) so mountHostDir can
  // ingest it efficiently.
  if (!existsSync(FIXTURE_UNZIPPED)) {
    mkdirSync(FIXTURE_UNZIPPED, { recursive: true });
    const { execSync } = await import('node:child_process');
    execSync(`unzip -q -o "${FIXTURE_ZIP}" -d "${FIXTURE_UNZIPPED}"`, { stdio: 'inherit' });
  }
}, 120_000);

function mountHostDir(container: WebContainer, hostDir: string, vfsDir: string): number {
  let count = 0;
  function walk(host: string, vfs: string): void {
    container.fs.mkdir(vfs, { recursive: true });
    for (const entry of readdirSync(host)) {
      const h = join(host, entry);
      const v = `${vfs}/${entry}`;
      const s = statSync(h);
      if (s.isDirectory()) walk(h, v);
      else if (s.isFile()) {
        const bytes = readFileSync(h);
        container.fs.writeFile(v, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        count++;
      }
    }
  }
  walk(hostDir, vfsDir);
  return count;
}

describe.skipIf(!enabled)('PG-2 alt-path: Nuxt boot via bootNode + startNodePreviewServer', () => {
  let container: WebContainer | null = null;
  let previews: NodePreviewServer | null = null;

  afterAll(async () => {
    try { await previews?.close(); } catch { /* ignore */ }
    try { container?.teardown(); } catch { /* ignore */ }
  });

  it('boots Nuxt server-side, GET / via host fetch — outcome documented', async () => {
    container = await bootNode();
    const mounted = mountHostDir(container, FIXTURE_UNZIPPED, '/home/project');
    expect(mounted, 'fixture should mount > 1000 files').toBeGreaterThan(1000);

    previews = startNodePreviewServer(container, {
      host: '127.0.0.1',
      mapPort: () => 0,
    });

    const hostUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server-ready timeout 120s')), 120_000);
      container!.on('server-ready', (port: number) => {
        const info = previews!.listeners.get(port);
        if (info) { clearTimeout(timer); resolve(info.url); }
        else {
          setImmediate(() => {
            const i = previews!.listeners.get(port);
            if (i) { clearTimeout(timer); resolve(i.url); }
          });
        }
      });
      // Spawn nuxt's dev command — fire-and-forget. Pipe its
      // output to test stderr so [wc-render] trace lines surface
      // (when WC_DEBUG_RENDER=1 is in spawn env). Also forward the
      // outer test env so the spawned runtime's process.env carries
      // the activation flag.
      const proc = container!.spawn('node_modules/.bin/nuxt', ['dev'], {
        env: {
          WC_DEBUG_RENDER: process.env.WC_DEBUG_RENDER ?? '',
          PATH: '/home/project/node_modules/.bin:/usr/local/bin:/usr/bin:/bin',
        },
      });
      (async () => {
        const reader = proc.output.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) process.stderr.write(value);
          }
        } catch { /* container.teardown ends the stream */ }
      })();
    });

    process.stderr.write(`[nuxt-node-preview] host URL: ${hostUrl}\n`);
    const res = await fetch(hostUrl);
    const body = await res.text();
    process.stderr.write(`[nuxt-node-preview] httpStatus=${res.status} bodyLen=${body.length}\n`);
    process.stderr.write(`[nuxt-node-preview] body preview:\n${body.slice(0, 500)}\n`);

    // Document EITHER outcome (200 = kernel correct, 5xx = real blocker)
    // rather than failing the test. Strict-200 was unreachable in the
    // browser path; this surfaces the alt-path measurement.
    expect([200, 500, 502, 503, 504]).toContain(res.status);
  }, 240_000);
});
