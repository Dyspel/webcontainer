/**
 * P5: HMR cascade — edit B, observe Vite serve B's new content while
 * A still imports B.
 *
 * The existing vite-hmr-browser-boot test edits the entry file and
 * checks the entry's transformed output. This file extends that to
 * a two-file cascade: A (`src/cascade-main.ts`) imports B
 * (`src/cascade-lib.ts`), we edit B, and within a 3-second budget
 * verify Vite is serving the new B content. A is checked separately
 * to confirm the import edge survived the cascade.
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
const TEST_PAGE = 'hmr-cascade-browser.html';
const FIXTURE_ZIP = 'vite-react-ts-test.zip';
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

// Capability gate: `enabled` composes playwright availability + demo
// page presence + WC_RUN_BROWSER_BOOT=1 opt-in. Skips on hosts without
// Playwright installed; runs locally when Playwright is installed and the
// env flag is set.
describe.skipIf(!enabled)('Vite HMR cascade — edit B, A still imports B, new B reflected', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('serves edited B within 3 s while preserving A\'s import edge', async () => {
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
          if (parsed && 'ok' in parsed && (parsed.ok === true || parsed.ok === false)) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 220_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean;
        wallMs?: number;
        mainStillImports?: boolean;
        stage?: string;
        lastBody?: string;
        err?: string;
      };
      expect(result.ok, `cascade failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);
      expect(result.mainStillImports, 'A no longer imports B after the edit').toBe(true);
      // 3-second budget per the goal's stated SLA; warn-only on wall.
      expect(result.wallMs ?? Number.MAX_SAFE_INTEGER).toBeLessThan(3000);
    } finally {
      await browser.close();
    }
  }, 280_000);
});
