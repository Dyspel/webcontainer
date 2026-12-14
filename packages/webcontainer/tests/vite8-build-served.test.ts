/**
 * P33c — vite 8's build output is actually SERVABLE.
 *
 * Artifacts on disk are not the claim; serving them is. The marker is the
 * hashed bundle reference (`/assets/index-<hash>.js`) rather than a bare
 * `<html`, because the outer demo shell answers 200 + HTML for any path and
 * has produced a round of vacuous greens before (P14c). A dev server emits
 * `/src/main.js` instead, so the marker is build-DISTINCT in both directions.
 *
 * Drives the same page as p18b via `?fw=vite8`, but from its own opt-in file
 * so p18b's gated rows are untouched until this one is measured (P33d).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'build-serve-generic-browser.html';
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

interface ServeResult {
  ok?: boolean;
  stage?: string;
  buildExit?: number;
  httpStatus?: number;
  bodyLen?: number;
  markerFound?: boolean;
  shellDetected?: boolean;
  buildTail?: string;
  errLines?: string[];
  previewUrl?: string;
  port?: number;
}

describe.skipIf(!enabled)('P33c — vite 8 (rolldown) build output serves real content', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) vite.proc.kill('SIGTERM'); });

  it('vite8: build output serves real content', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(700_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[vite8-serve:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=vite8`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<ServeResult>(page, {
        timeoutMs: 680_000, pollMs: 1000, label: 'vite8-build-served',
      });
      // eslint-disable-next-line no-console
      console.log('[vite8-serve]', JSON.stringify({
        ok: r.ok, stage: r.stage, buildExit: r.buildExit, httpStatus: r.httpStatus,
        bodyLen: r.bodyLen, markerFound: r.markerFound, shellDetected: r.shellDetected,
        port: r.port, previewUrl: r.previewUrl,
      }));
      // eslint-disable-next-line no-console
      console.log('[vite8-serve] errLines', JSON.stringify(r.errLines ?? []).slice(0, 1500));
      // eslint-disable-next-line no-console
      console.log('[vite8-serve] buildEnd', JSON.stringify((r.buildTail ?? '').slice(-700)));

      expect(r.buildExit, `build did not exit 0 — ${(r.buildTail ?? '').slice(-500)}`).toBe(0);
      expect(r.httpStatus, `GET / did not return 200 (stage=${r.stage})`).toBe(200);
      expect(r.shellDetected, 'the outer demo shell answered, not the built app').toBe(false);
      expect(r.markerFound, 'no hashed bundle reference in the served HTML').toBe(true);
    } finally {
      await browser.close();
    }
  }, 700_000);
});
