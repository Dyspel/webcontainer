/**
 * vite 8 keeps serving when the page's main thread meets a contended lock in
 * rolldown's wasm.
 *
 * rolldown shares its memory with pool threads. A browser refuses to block
 * the main thread, so a contended Rust lock there trapped with "Atomics.wait
 * cannot be called in this context" and the dev server then failed every
 * later request. Serial requests hit it about once in 48 runs; parallel ones
 * hit it within 16 edits in 6 of 6. worker/builtins/wasm-main-wait.ts polls
 * instead.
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
const TEST_PAGE = 'vite8-contention-browser.html';
const FIXTURE_ZIP = 'vite-svelte-ts-test.zip';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/${FIXTURE_ZIP}`)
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

describe.skipIf(!enabled)('vite 8 under parallel requests', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('serves 40 edits with no error response', async () => {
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
        ok: boolean; edits?: number;
        wait?: { rewritten: number; waits: number; served: number; timeouts: number; longestMs: number } | null;
      };
      // eslint-disable-next-line no-console
      console.log('[vite8-contention]', JSON.stringify({ ok: result.ok, edits: result.edits, wait: result.wait }));
      expect(result.ok, JSON.stringify(result).slice(0, 2500)).toBe(true);
      expect(result.edits).toBe(40);
      // The rewrite applied; `waits` is left unasserted, since contention is a matter of timing.
      expect(result.wait?.rewritten).toBeGreaterThan(0);
      expect(result.wait?.timeouts).toBe(0);
    } finally {
      await browser.close();
    }
  }, 280_000);
});
