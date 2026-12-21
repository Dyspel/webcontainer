/**
 * RedSwan app: Vite 7 + React 19 + react-router-dom + ethers +
 * framer-motion, booted end-to-end inside the webcontainer and
 * driven from a real browser tab.
 *
 * Goal-driven test (`/goal make sure Vite loads perfectly`): exercises
 * a downloaded user template against the live kernel to surface any
 * regressions that the synthetic framework matrix misses (notably
 * ethers' CJS + bundled WebAssembly secp256k1 path and framer-motion's
 * deep ESM tree).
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
const TEST_PAGE = 'redswan-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/redswan-test.zip`)
  && optedIn;

interface ViteCtx { proc: ChildProcess; port: number }

async function bootVite(): Promise<ViteCtx> {
  // A random port can already be taken (5400 and 5432 are on the test
  // server), and --strictPort then exits at once: try a few.
  for (let attempt = 1; ; attempt++) {
    try { return await bootViteOnce(); } catch (e) {
      if (attempt >= 5 || !/exited before banner/.test(String(e))) throw e;
    }
  }
}

async function bootViteOnce(): Promise<ViteCtx> {
  // Pick a port well above the default 5173 contended range — parallel
  // bg jobs in this repo routinely hold 5173-5199.
  const desiredPort = 5400 + Math.floor(Math.random() * 80);
  const proc = spawn('npx', ['vite', '--port', String(desiredPort), '--strictPort'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 60_000);
    let buf = '';
    const onChunk = (chunk: Buffer) => {
      // Strip ANSI escapes — Vite colourises "Local:" and the URL, so
      // a literal "Local:\s+http" regex never matches the raw bytes.
      buf += chunk.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      const m = buf.match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/);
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

describe.skipIf(!enabled)('RedSwan Vite app — install, boot, transform, HMR', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('installs deps in-kernel, boots Vite, transforms entries, observes an HMR edit', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(360_000);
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
          if (parsed && 'ok' in parsed) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 340_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean; marker?: string; stage?: string; err?: string;
        lastBody?: string; devLog?: string; depResults?: unknown;
      };
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 2400)}`).toBe(true);
      expect(result.marker).toMatch(/^WC_REDSWAN_EDIT_/);
    } finally {
      await browser.close();
    }
  }, 400_000);
});
