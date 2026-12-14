/**
 * P7c — re-drive the disputed "shared limit with StackBlitz" rows against the
 * REAL @webcontainer/api, in the same page, with identical probe source.
 *
 * Differential discipline (P6b): a limit we share is parity; a limit only WE
 * have is a defect wearing parity's clothes. Report-only — this records what
 * both runtimes actually do so docs/PARITY.md can cite a dated observation
 * instead of one remembered session.
 *
 * Opt-in: WC_RUN_BROWSER_BOOT=1 WC_RUN_SB_SIDE_BY_SIDE=1 (real StackBlitz is
 * fetched live from their CDN, so this must not run by default).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'sb-limits-head-to-head.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1' && process.env.WC_RUN_SB_SIDE_BY_SIDE === '1';
const enabled = optedIn
  && existsSync(resolvePath(__dirname, '../../../node_modules/playwright'))
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/node_modules/@webcontainer/api`);

interface ViteCtx { proc: ChildProcess; port: number }
let vite: ViteCtx | null = null;
/** Deliberately CORS-hostile: never sends Access-Control-Allow-Origin. */
let hostile: { server: Server; url: string } | null = null;

beforeAll(async () => {
  if (!enabled) return;
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 60_000);
    const onChunk = (c: Buffer) => { const m = c.toString().match(/localhost:(\d+)/); if (m) { clearTimeout(timer); res(Number(m[1])); } };
    proc.stdout!.on('data', onChunk); proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(timer); rej(new Error('vite exited')); });
  });
  vite = { proc, port };

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' }); // no ACAO, on purpose
    res.end('NO_CORS_PAYLOAD');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  hostile = { server, url: `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/x` };
}, 90_000);

afterAll(() => { vite?.proc.kill(); hostile?.server.close(); });

describe.skipIf(!enabled)('P7c: disputed shared-limit rows vs real StackBlitz', () => {
  it('records what BOTH runtimes do for each disputed limit', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message.slice(0, 200)));
      await page.goto(`http://127.0.0.1:${vite!.port}/${TEST_PAGE}?target=${encodeURIComponent(hostile!.url)}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<{
        ok: boolean; err?: string;
        rows?: Array<{ id: string; ours: Record<string, unknown>; sb: Record<string, unknown>; same: boolean }>;
      }>(page, { timeoutMs: 300_000, pollMs: 1000, label: 'sb-limits-head-to-head' });

      expect(r.ok, `head-to-head failed: ${r.err ?? JSON.stringify(r).slice(0, 600)}`).toBe(true);
      for (const row of r.rows ?? []) {
        // eslint-disable-next-line no-console
        console.log(`[p7c] ${row.id} same=${row.same}\n        ours=${JSON.stringify(row.ours)}\n        sb  =${JSON.stringify(row.sb)}`);
      }
      expect((r.rows ?? []).length, 'no rows produced').toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 360_000);
});
