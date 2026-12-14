/**
 * Persistence-reload across a real page refresh.
 *
 * Two-phase test:
 *   1. Load demo/reference/persistence-reload.html?phase=write&seed=N — page
 *      boots WebContainer, writes a marker file, calls
 *      PersistenceManager.saveSnapshot() which writes to IndexedDB.
 *   2. Same Playwright context, navigate to ?phase=read — page
 *      boots a FRESH WebContainer, calls restoreSnapshot() which
 *      reads back the IndexedDB snapshot and mount()s it, then
 *      reads the marker file.
 *
 * Chromium preserves IndexedDB for the origin across navigations
 * within the same context, so the second load sees the data the
 * first load wrote. This is the "kernel.export → IndexedDB →
 * kernel.mount" cycle running end-to-end under a real browser.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'persistence-reload.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && optedIn;

interface ViteCtx { proc: ChildProcess; port: number; }

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (chunk: Buffer) => {
      const m = chunk.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    };
    proc.stdout!.on('data', onChunk);
    proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(timer); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}

async function tearDownVite(ctx: ViteCtx): Promise<void> {
  ctx.proc.kill('SIGTERM');
  await new Promise((res) => setTimeout(res, 200));
}

describe.skipIf(!enabled)('Persistence reload across page refresh (R6 browser side)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('write→reload→read survives IndexedDB cycle', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:pageerror]', err.message);
      });

      const seed = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const baseUrl = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`;

      // Phase 1: write + saveSnapshot
      await page.goto(`${baseUrl}?phase=write&seed=${seed}`, { waitUntil: 'domcontentloaded' });
      const writeResult = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const s = JSON.parse(el.textContent ?? '');
          return ('ok' in s) ? s : null;
        } catch { return null; }
      }, { timeout: 60_000, polling: 250 });
      const wrote = await writeResult.jsonValue() as { ok: boolean; wrote?: string; err?: string };
      expect(wrote.ok, `write phase failed: ${JSON.stringify(wrote).slice(0, 400)}`).toBe(true);
      expect(wrote.wrote).toMatch(new RegExp(seed));

      // Phase 2: navigate to the read phase. Same context →
      // IndexedDB persists. New page load → fresh WC instance.
      await page.goto(`${baseUrl}?phase=read&seed=${seed}`, { waitUntil: 'domcontentloaded' });
      const readResult = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const s = JSON.parse(el.textContent ?? '');
          return ('ok' in s) ? s : null;
        } catch { return null; }
      }, { timeout: 60_000, polling: 250 });
      const read = await readResult.jsonValue() as { ok: boolean; read?: string; err?: string };
      expect(read.ok, `read phase failed: ${JSON.stringify(read).slice(0, 400)}`).toBe(true);
      // The marker content includes the seed from the WRITE phase,
      // confirming we restored what the previous page wrote (not a
      // stale snapshot from an earlier test run).
      expect(read.read, `restored content mismatch: ${read.read}`).toMatch(new RegExp(seed));
    } finally {
      await browser.close();
    }
  }, 180_000);
});
