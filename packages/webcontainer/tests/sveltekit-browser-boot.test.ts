/**
 * SvelteKit dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as astro-browser-boot.test.ts. Spawns outer Vite to serve
 * the demo, opens Chromium via Playwright, loads
 * sveltekit-dev-server-browser.html, waits for { ok: true } with a
 * Vite ready-banner log tail (SvelteKit's dev server IS a Vite plugin).
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'sveltekit-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/sveltekit-test.zip`)
  && optedIn;

interface ViteCtx { proc: ChildProcess; port: number }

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

describe.skipIf(!enabled)('SvelteKit dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a SvelteKit project, runs npm run dev, reaches ready banner', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(220_000);
      ctx.setDefaultNavigationTimeout(30_000);
      const page = await ctx.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          // eslint-disable-next-line no-console
          console.error(`[browser:${msg.type()}]`, msg.text());
        }
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:pageerror]', err.message);
      });

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const result = await waitForPageResult<{ ok: boolean; skLogTail?: string; stage?: string; err?: string; httpStatus?: number; bodyLen?: number; containsHtml?: boolean; bodyHead?: string; port?: number; hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number; hmrErrTail?: string }>(page, { timeoutMs: 180_000, pollMs: 500, label: 'sveltekit-browser-boot' });
      // Always dump (success OR failure) so we can audit GET / status
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('/tmp/pg-sveltekit-fail.json', JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
      // eslint-disable-next-line no-console
      console.log(`[sveltekit-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
      // P9b: reject stub signatures. The L8af/L8ag/L8ah/L8an patches used to
      // turn SSR errors into 200s carrying the very markers these rows assert
      // — that is how the Astro row read green for months while every render
      // threw. The patches are deleted; this guard makes their return
      // impossible to miss.
      expect(result.bodyHead ?? '', 'body is an SSR-error stub, not a real render')
        .not.toMatch(/L8a[fghn] stub|Astro starting\.\.\.|stub html/);
      // HMR probe — reported BEFORE assertions (Issue 2): edit
      // src/routes/+page.svelte via container.fs, poll GET / for the
      // marker, restore. See docs/PARITY.md HMR coverage status.
      // eslint-disable-next-line no-console
      console.log(`[sveltekit-hmr] ok=${result.hmrOk} ms=${result.hmrMs} lastStatus=${result.hmrLastStatus} errTail=${(result.hmrErrTail ?? '').slice(0, 200)}`);
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1500)}`).toBe(true);
      expect(result.skLogTail ?? '').toMatch(/VITE\s+v\d|Local:\s+http|ready in/);
      expect(result.httpStatus, `GET / did not return 200 (got ${result.httpStatus}); bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(200);
      expect(result.containsHtml).toBe(true);
      // HMR is part of the verified surface for sveltekit: edit
      // through container.fs propagated to the served page in ~1s
      // (verified 2026-07-03; see docs/PARITY.md HMR coverage).
      expect(result.hmrOk, `sveltekit HMR failed: lastStatus=${result.hmrLastStatus} errTail=${(result.hmrErrTail ?? '').slice(0, 300)}`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
