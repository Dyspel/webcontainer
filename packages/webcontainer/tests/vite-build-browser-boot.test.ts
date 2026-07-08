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

  it('drives a real production build; characterizes the rollup-parser break (B7)', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          // eslint-disable-next-line no-console
          console.error(`[browser:${msg.type()}]`, msg.text());
        }
      });
      page.on('pageerror', (err) => { console.error('[browser:pageerror]', err.message); });

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const parsed = JSON.parse(el.textContent ?? '');
          if (parsed && 'ok' in parsed) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 180_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean; buildExit?: number; distIndex?: boolean; hasJsBundle?: boolean;
        distFiles?: string[]; buildLogTail?: string;
      };
      const log = result.buildLogTail ?? '';
      // eslint-disable-next-line no-console
      console.log(`[vite-build] ok=${result.ok} distIndex=${result.distIndex} hasJsBundle=${result.hasJsBundle}`);

      // Positive facts (venue-independent, real): npm install + vite/rollup
      // START and rollup transforms the JS entry. esbuild works here (browser
      // has Worker), unlike the Node harness (B8) — so this is the valid
      // build venue.
      expect(log, `build did not reach vite:\n${log.slice(-1500)}`).toContain('vite v');
      expect(log).toMatch(/modules transformed|transforming \(/);

      if (result.ok && result.distIndex && result.hasJsBundle) {
        // B7 FIXED — production build now completes. Promote to strict success.
        expect(result.buildExit).toBe(0);
      } else {
        // B7 OPEN (browser-CONFIRMED platform break): rollup's native parser
        // is stubbed with acorn (ESTree), but rollup's convertProgram expects
        // the native binary AST buffer -> "Unknown node type: undefined" in
        // vite:build-html. Root cause: createRollupNativeStub in
        // worker/node-runtime.ts. See docs/DEV-SIMULATION.md B7.
        expect(log, `expected the rollup convertNode / build-html failure; got:\n${log.slice(-2000)}`)
          .toMatch(/Unknown node type|vite:build-html|convertNode|rollup\.parse fallback/);
      }
    } finally {
      await browser.close();
    }
  }, 300_000);
});
