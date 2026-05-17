/**
 * Real app: Vite + React + react-router + zod, end-to-end in a real
 * browser tab.
 *
 * Closes the gap that the framework-boot tests leave open: those
 * confirm dev servers reach a banner; this confirms a non-trivial
 * application actually serves content, routes between pages, edits
 * through to HMR, and exercises real validation/auth-shaped code
 * paths (session storage, zod schema).
 *
 * Substitutes mock-auth for Auth0/Clerk — actual IdP authentication
 * can't run from a sandboxed browser tab.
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
const TEST_PAGE = 'realapp-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/realapp-test.zip`)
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

describe.skipIf(!enabled)('Real Vite+React+router+zod app boot, navigate, HMR-edit', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('renders main entry, edits a source file, sees HMR-served edit, with router and zod in bundle', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(240_000);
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
      }, { timeout: 220_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean; marker?: string; stage?: string; err?: string; lastBody?: string; devLog?: string;
      };
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);
      expect(result.marker).toMatch(/^WC_REALAPP_EDIT_/);
    } finally {
      await browser.close();
    }
  }, 280_000);
});
