/**
 * P33c — `vite build` under rolldown produces real artifacts.
 *
 * Vite 8 bundles with rolldown (a napi-rs addon) instead of rollup, so this
 * exercises a different code path from the vite 5 build row: the wasi binding
 * has to load, instantiate off the sync-compile ceiling, and then actually
 * bundle. Differential on record — the SAME fixture built natively on
 * real Node emitted dist/index.html plus
 * assets/index-BojinNHz.js — so anything failing here is ours.
 *
 * Kept in its own opt-in file rather than added to p13c's CASES: that file's
 * rows are gated, and a new row must be measured before it can be claimed.
 * Promotion to the gate is P33d, and only if green.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'generic-build-browser.html';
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

interface BuildResult {
  ok?: boolean;
  buildExit?: number;
  producedDirs?: string[];
  artifacts?: Record<string, string[] | string>;
  buildLogTail?: string;
  buildErrLines?: string[];
}

describe.skipIf(!enabled)('P33c — vite 8 (rolldown) production build', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) vite.proc.kill('SIGTERM'); });

  it('vite build emits dist/index.html and an assets dir', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(600_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[vite8-build:pageerror]', e.message));
      const url = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`
        + '?fixture=vite8-test.zip&exec=node&args=node_modules/.bin/vite,build&out=dist'
        // rolldown's pool threads block on Atomics.wait: real threads only.
        + '&env=WC_REAL_FILE_WORKERS=1';
      await page.goto(url, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<BuildResult>(page, {
        timeoutMs: 540_000, pollMs: 1000, label: 'vite8-build',
      });
      // eslint-disable-next-line no-console
      console.log('[vite8-build]', JSON.stringify({
        buildExit: r.buildExit, producedDirs: r.producedDirs, artifacts: r.artifacts,
      }).slice(0, 900));
      // eslint-disable-next-line no-console
      console.log('[vite8-build] errLines', JSON.stringify(r.buildErrLines ?? []).slice(0, 6000));
      // eslint-disable-next-line no-console
      console.log('[vite8-build] logEnd', JSON.stringify((r.buildLogTail ?? '').slice(-3000)));

      expect(r.buildExit, `build did not exit 0 — log=${(r.buildLogTail ?? '').slice(-600)}`).toBe(0);
      const dist = r.artifacts?.dist;
      expect(Array.isArray(dist), `dist absent: ${JSON.stringify(dist)}`).toBe(true);
      // An exit-0 build that emitted nothing is the exact shape this repo has
      // been fooled by three times, so name the files rather than the dir.
      expect(dist as string[]).toContain('index.html');
      expect(dist as string[]).toContain('assets');
    } finally {
      await browser.close();
    }
  }, 600_000);
});
