/**
 * SvelteKit form ACTION (POST) end-to-end in a real browser tab (B13).
 * Injects a default action route, POSTs form data through the NetworkBridge,
 * and asserts the action parsed the body and returned its data — exercising
 * IncomingMessage.pause()/resume() flow control. Opt-in (WC_RUN_BROWSER_BOOT=1).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'sveltekit-actions-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && existsSync(`${DEMO_DIR}/sveltekit-test.zip`);

interface ViteCtx { proc: ChildProcess; port: number; }
async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((res, rej) => {
    const t = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const on = (c: Buffer) => { const m = c.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/); if (m) { clearTimeout(t); res(Number(m[1])); } };
    proc.stdout!.on('data', on); proc.stderr!.on('data', on);
    proc.on('exit', () => { clearTimeout(t); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}
async function tearDownVite(ctx: ViteCtx): Promise<void> { ctx.proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 200)); }

describe.skipIf(!enabled)('SvelteKit form action POST in a real browser (B13)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('a default form action parses the POST body and returns its data', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => { if (m.type() === 'error') console.error('[browser:error]', m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });
      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result'); if (!el) return null;
        try { const p = JSON.parse(el.textContent ?? ''); return (p && 'ok' in p) ? p : null; } catch { return null; }
      }, undefined, { timeout: 150_000, polling: 500 });
      const r = await handle.jsonValue() as { ok: boolean; postStatus?: number; actionOk?: boolean; postHead?: string; devLogTail?: string; };
      // eslint-disable-next-line no-console
      console.log(`[sk-action] status=${r.postStatus} actionOk=${r.actionOk}`);
      expect(r.ok, `form action failed: ${JSON.stringify({ ...r, devLogTail: (r.devLogTail ?? '').slice(-800) }).slice(0, 1800)}`).toBe(true);
      expect(r.actionOk, `action did not echo body (postHead=${(r.postHead ?? '').slice(0, 300)})`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
