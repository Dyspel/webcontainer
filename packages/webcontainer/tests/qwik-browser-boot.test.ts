/**
 * Qwik dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as astro/sveltekit-browser-boot.test.ts. Spawns outer
 * Vite to serve the demo, opens Chromium via Playwright, loads
 * qwik-dev-server-browser.html, waits for { ok: true } with a
 * Vite ready-banner log tail (Qwik's dev server is a Vite plugin).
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
const TEST_PAGE = 'qwik-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/qwik-test.zip`)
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

describe.skipIf(!enabled)('Qwik dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a Qwik project, runs npm run dev, reaches ready banner', async () => {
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
      }, { timeout: 200_000, polling: 500 });
      const result = await handle.jsonValue() as { ok: boolean; hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number; devLogTail?: string; stage?: string; err?: string; httpStatus?: number; bodyLen?: number; containsHtml?: boolean; bodyHead?: string; port?: number };
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('/tmp/pg-qwik-fail.json', JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
      // eslint-disable-next-line no-console
      console.log(`[qwik-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
      // P9b: reject stub signatures. The L8af/L8ag/L8ah/L8an patches used to
      // turn SSR errors into 200s carrying the very markers these rows assert
      // — that is how the Astro row read green for months while every render
      // threw. The patches are deleted; this guard makes their return
      // impossible to miss.
      expect(result.bodyHead ?? '', 'body is an SSR-error stub, not a real render')
        .not.toMatch(/L8a[fghn] stub|Astro starting\.\.\.|stub html/);
      // HMR probe — reported BEFORE assertions (Issue 2).
      // eslint-disable-next-line no-console
            console.log(`[qwik-hmr-edit] applied=${(result as Record<string, unknown>).hmrEditApplied}`);
console.log(`[qwik-hmr] ok=${result.hmrOk} ms=${result.hmrMs} lastStatus=${result.hmrLastStatus}`);
            // P27b: the boundary probes. Without these the row only ever said
            // "the page lacks the marker", which is a shape, not a mechanism.
            // eslint-disable-next-line no-console
            console.log('[qwik-hmr-boundary]', JSON.stringify({
              module: (result as Record<string, unknown>).hmrModuleStatus,
              moduleHasMarker: (result as Record<string, unknown>).hmrModuleHasMarker,
              bust: (result as Record<string, unknown>).hmrBustStatus,
              bustHasMarker: (result as Record<string, unknown>).hmrBustHasMarker,
              guestSees: (result as Record<string, unknown>).hmrGuestSees,
              guestEditOk: (result as Record<string, unknown>).hmrGuestEditOk,
              guestEditModuleHasMarker: (result as Record<string, unknown>).hmrGuestEditModuleHasMarker,
              chokidar: (result as Record<string, unknown>).chokidar,
              chokidarFiles: (result as Record<string, unknown>).chokidarFiles,
              watchLog: (result as Record<string, unknown>).watchLog,
              viteChange: (result as Record<string, unknown>).viteChange,
              moduleHead: String((result as Record<string, unknown>).hmrModuleHead ?? '').slice(0, 200),
            }));
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);
      expect(result.httpStatus, `GET / did not return 200 (got ${result.httpStatus}); bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(200);
      expect(result.containsHtml, `response missing <html (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      expect(result.devLogTail ?? '').toMatch(/VITE\s+v\d|Local:\s+http|ready in/i);
    } finally {
      await browser.close();
    }
  }, 260_000);
});
