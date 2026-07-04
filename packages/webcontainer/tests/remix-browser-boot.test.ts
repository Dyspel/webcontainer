/**
 * Remix dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as astro/sveltekit-browser-boot.test.ts. Spawns outer
 * Vite to serve the demo, opens Chromium via Playwright, loads
 * remix-dev-server-browser.html, waits for { ok: true } with a
 * dev-server ready-banner log tail (Remix's dev runs on Vite under
 * the hood).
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

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'remix-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/remix-test.zip`)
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

describe.skipIf(!enabled)('Remix dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a Remix project, runs npm run dev, reaches ready banner', async () => {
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

      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const parsed = JSON.parse(el.textContent ?? '');
          if (parsed && 'ok' in parsed && parsed.ok === true) return parsed;
          if (parsed && 'ok' in parsed && parsed.ok === false) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 240_000, polling: 500 });
      const result = await handle.jsonValue() as { ok: boolean; hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number; bannerSeen?: boolean; devLogTail?: string; stage?: string; err?: string; httpStatus?: number; bodyLen?: number; containsHtml?: boolean; bodyHead?: string; port?: number };
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('/tmp/pg3-remix-fail.json', JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
      // eslint-disable-next-line no-console
      console.log(`[remix-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml} bannerSeen=${result.bannerSeen}`);
      // HMR probe — reported BEFORE assertions (Issue 2).
      // eslint-disable-next-line no-console
      console.log(`[remix-hmr] ok=${result.hmrOk} ms=${result.hmrMs} lastStatus=${result.hmrLastStatus}`);
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);
      expect(result.httpStatus, `GET / did not return 200 (got ${result.httpStatus}); bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(200);
      expect(result.containsHtml, `response missing <html (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      const logTail = result.devLogTail ?? '';
      expect(
        result.bannerSeen || logTail.includes('bridge-port-ready') || /VITE\s+v\d|Local:\s+http|ready in|remix/i.test(logTail),
        'dev server not detected via banner or bridge.ports()',
      ).toBe(true);
    } finally {
      await browser.close();
    }
  }, 300_000);
});
