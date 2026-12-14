/**
 * Vite HMR end-to-end inside a real Firefox tab.
 *
 * Cross-browser companion to vite-hmr-browser-boot.test.ts. Same
 * scenario; engine swap surfaces SharedArrayBuffer, Service Worker,
 * COOP/COEP, and HMR-WebSocket behavior that differs between
 * Blink/Gecko.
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
const TEST_PAGE = 'vite-hmr-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const firefoxAvailable = existsSync(`${process.env.HOME ?? ''}/.cache/ms-playwright`)
  && (() => {
    try {
      // Playwright stores firefox under firefox-<rev>; existsSync of
      // a parent dir + glob would be cleaner but we just probe.
      const fs = require('node:fs');
      const dirs = fs.readdirSync(`${process.env.HOME}/.cache/ms-playwright`);
      return dirs.some((d: string) => d.startsWith('firefox-'));
    } catch { return false; }
  })();
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && firefoxAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/test-dispel-master.zip`)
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

// Capability gate: `enabled` composes playwright availability + demo
// page presence + WC_RUN_BROWSER_BOOT=1 opt-in. Skips on hosts without
// Playwright installed; runs locally when Playwright is installed and the
// env flag is set.
describe.skipIf(!enabled)('Vite HMR end-to-end inside a real Firefox tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('boots Vite under Firefox, edits a source file, and serves the edited content', async () => {
    const { firefox } = await import('playwright');
    const browser = await firefox.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(240_000);
      ctx.setDefaultNavigationTimeout(30_000);
      const page = await ctx.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          // eslint-disable-next-line no-console
          console.error(`[firefox:${msg.type()}]`, msg.text());
        }
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[firefox:pageerror]', err.message);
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
      }, { timeout: 220_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean; marker?: string; stage?: string; err?: string; lastBody?: string;
      };
      expect(result.ok, `Firefox HMR failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);
      expect(result.marker).toMatch(/^WC_HMR_PROOF_/);
    } finally {
      await browser.close();
    }
  }, 270_000);
});
