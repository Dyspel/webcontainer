/**
 * Vite PRODUCTION BUILD end-to-end in a real browser tab.
 *
 * Companion to vite-browser-boot.test.ts (which proves the dev server).
 * This drives `npm run build` (vite/rollup production build) inside the
 * kernel in a real Chromium tab — the valid venue for builds, since the
 * browser has the `Worker` global that esbuild-wasm needs (the Node
 * harness does not; see docs/DEV-SIMULATION.md B8). Asserts a real dist/
 * bundle (index.html + a hashed JS asset) is emitted.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 (heavy: install + rollup bundle).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'vite-build-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn
  && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/test-dispel-master.zip`);

interface ViteCtx { proc: ChildProcess; port: number; }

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

async function tearDownVite(ctx: ViteCtx): Promise<void> {
  ctx.proc.kill('SIGTERM');
  await new Promise((res) => setTimeout(res, 200));
}

describe.skipIf(!enabled)('vite production build inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('runs npm install + npm run build and emits a real dist/ bundle (B7 fixed)', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--enable-features=WebAssemblyUnlimitedSyncCompilation',
        '--js-flags=--max-old-space-size=4096',
        '--disable-dev-shm-usage',
      ],
    });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.error(`[browser:${m.type()}]`, m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      page.on('crash', () => console.error('[browser:CRASH] page crashed (likely OOM during build)'));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });
      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result'); if (!el) return null;
        try { const p = JSON.parse(el.textContent ?? ''); return (p && 'ok' in p) ? p : null; } catch { return null; }
      }, undefined, { timeout: 240_000, polling: 1000 });
      const r = await handle.jsonValue() as {
        ok: boolean; buildExit?: number; distIndex?: boolean; hasJsBundle?: boolean;
        distFiles?: string[]; assetFiles?: string[]; buildLogTail?: string;
      };
      // eslint-disable-next-line no-console
      console.log(`[vite-build] exit=${r.buildExit} distIndex=${r.distIndex} hasJsBundle=${r.hasJsBundle} dist=${JSON.stringify(r.distFiles)}`);
      // B7 FIXED: rollup's native binding is routed to @rollup/wasm-node (real
      // AST buffer), so the production build COMPLETES and emits dist/.
      expect(r.ok, `production build did not complete: ${JSON.stringify({ ...r, buildLogTail: (r.buildLogTail ?? '').slice(-2200) }).slice(0, 2800)}`).toBe(true);
      expect(r.buildExit).toBe(0);
      expect(r.distIndex, 'dist/index.html not emitted').toBe(true);
      expect(r.hasJsBundle, 'no hashed JS bundle in dist/assets').toBe(true);
    } finally {
      await browser.close();
    }
  }, 300_000);
});
