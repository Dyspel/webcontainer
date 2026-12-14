/**
 * SvelteKit tier-2 (server `load()`) + tier-3 (`+server.js` endpoint)
 * end-to-end in a real browser tab. Injects two routes into the working
 * SvelteKit dev boot and drives GET /loaded (SSR load data) + GET
 * /api/ping (JSON endpoint) through the in-container NetworkBridge.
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
const TEST_PAGE = 'sveltekit-tier23-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && existsSync(`${DEMO_DIR}/sveltekit-test.zip`);

interface ViteCtx { proc: ChildProcess; port: number; }
async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (c: Buffer) => { const m = c.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/); if (m) { clearTimeout(timer); res(Number(m[1])); } };
    proc.stdout!.on('data', onChunk); proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(timer); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}
async function tearDownVite(ctx: ViteCtx): Promise<void> { ctx.proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 200)); }

describe.skipIf(!enabled)('SvelteKit tier-2 load() + tier-3 endpoint in a real browser', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('SSR server load() renders data AND a +server.js endpoint returns JSON', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.error(`[browser:${m.type()}]`, m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });
      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result'); if (!el) return null;
        try { const p = JSON.parse(el.textContent ?? ''); return (p && 'ok' in p) ? p : null; } catch { return null; }
      }, undefined, { timeout: 150_000, polling: 500 });
      const r = await handle.jsonValue() as {
        ok: boolean; s2LoadOk?: boolean; s3EndpointOk?: boolean; loadedStatus?: number;
        pingStatus?: number; loadedHead?: string; pingBody?: string; devLogTail?: string; stage?: string; err?: string;
      };
      // eslint-disable-next-line no-console
      console.log(`[sk-tier23] load=${r.loadedStatus}(${r.s2LoadOk}) ping=${r.pingStatus}(${r.s3EndpointOk})`);
      expect(r.ok, `tier2/3 failed: ${JSON.stringify({ ...r, devLogTail: (r.devLogTail ?? '').slice(-1200) }).slice(0, 2200)}`).toBe(true);
      expect(r.s2LoadOk, `server load() did not render data (loadedHead=${(r.loadedHead ?? '').slice(0, 300)})`).toBe(true);
      expect(r.s3EndpointOk, `+server.js endpoint did not return JSON (pingBody=${r.pingBody})`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
