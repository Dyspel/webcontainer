/**
 * P33c — HMR for vite 8 (rolldown), under the DEFAULT isolated boot.
 *
 * The page's vite8 row uses `probe: 'MODULE'` from the start: an SPA's
 * index.html never changes, so the edited module must be re-fetched at its
 * OWN url and carry the marker there. Asserting on the HTML would be
 * unfalsifiable, and qwik taught that the served document can be stale while
 * transforms are fresh — the module URL is the discriminator that tells those
 * apart.
 *
 * Its own opt-in file so p18a's gated rows stay untouched until this is
 * measured; promotion is P33d, and only if green.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'isolated-hmr-generic-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/vite8-test.zip`);

interface ViteCtx { proc: ChildProcess; port: number }

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (c: Buffer) => {
      const m = c.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    };
    proc.stdout!.on('data', onChunk);
    proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(timer); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}

interface HmrResult {
  ok: boolean; fw?: string; port?: number; editPath?: string; editApplied?: boolean;
  hmrOk?: boolean; hmrMs?: number; lastStatus?: number; lastLen?: number;
  shellDetected?: boolean; baselineLen?: number; devLogTail?: string; stage?: string; err?: string;
}

describe.skipIf(!enabled)('P33c — vite 8 (rolldown) HMR under the DEFAULT isolated boot', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) vite.proc.kill('SIGTERM'); });

  it('vite8: edit is served under the DEFAULT isolated boot', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(560_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[vite8-hmr:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=vite8`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<HmrResult>(page, {
        timeoutMs: 540_000, pollMs: 1000, label: 'vite8-hmr',
      });
      // eslint-disable-next-line no-console
      console.log('[vite8-hmr]', JSON.stringify({
        ok: r.ok, stage: r.stage, hmrOk: r.hmrOk, hmrMs: r.hmrMs, lastStatus: r.lastStatus,
        editApplied: r.editApplied, editPath: r.editPath, baselineLen: r.baselineLen,
        lastLen: r.lastLen, shellDetected: r.shellDetected,
      }));
      // eslint-disable-next-line no-console
      console.log('[vite8-hmr] tail', JSON.stringify((r.devLogTail ?? r.err ?? '').slice(-900)));

      expect(r.editApplied, `the edit did not modify the file (wrong target?) — editPath=${r.editPath}`).toBe(true);
      expect(r.shellDetected, 'served the OUTER demo shell — previewUrl was not intercepted').toBe(false);
      expect(r.ok, `vite8 isolated HMR failed at stage=${r.stage}: ${JSON.stringify(r).slice(0, 800)}`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 600_000);
});
