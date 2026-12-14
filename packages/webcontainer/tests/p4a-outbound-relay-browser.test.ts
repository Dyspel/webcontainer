/**
 * P4a EXIT (browser half) — the outbound relay in a real page.
 *
 * The Node tests prove the seam and the RPC leg; this proves the whole path
 * inside real Chromium, on the DEFAULT (isolated) boot:
 *
 *   guest http.get('http://relay-target.invalid/...')  — a host that does not
 *   resolve and would be CORS-blocked if it did — reaches the host relay over
 *   RPC, the host satisfies it same-origin, and the bytes arrive in the guest.
 *
 * A correct body is therefore only possible via the relay.
 *
 * ALSO asserts the same path for `XMLHttpRequest` (P6a). That needs a real
 * browser to mean anything: a Worker ships a NATIVE XHR, so this is the one
 * realm where our relay-aware replacement could fail to take effect, leaving a
 * client to issue the request from the guest's own opaque origin. The Node
 * tests cannot detect that — there is no native XHR there to lose to. The
 * probe reports `XMLHttpRequest.name` so the assertion proves WHOSE
 * implementation ran, not merely that a request succeeded.
 *
 * Opt-in (WC_RUN_BROWSER_BOOT=1) + visible skip when Playwright or the demo
 * page is absent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'outbound-relay-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`);

interface ViteCtx { proc: ChildProcess; port: number }

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (chunk: Buffer) => {
      const m = chunk.toString().match(/localhost:(\d+)/);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    };
    proc.stdout!.on('data', onChunk);
    proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(timer); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}

let vite: ViteCtx | null = null;

beforeAll(async () => {
  if (!enabled) return;
  vite = await bootVite();
}, 60_000);

afterAll(() => { vite?.proc.kill('SIGKILL'); });

describe('P4a: outbound relay carries a guest request in a real browser', () => {
  it('guest reaches an unreachable external host via the host relay', async (ctx) => {
    if (!optedIn) return ctx.skip('WC_RUN_BROWSER_BOOT=1 not set');
    if (!enabled) return ctx.skip('playwright or demo/reference/outbound-relay-browser.html missing');

    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => {
        if (m.type() === 'error') console.error('[browser:error]', m.text().slice(0, 200));
      });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message.slice(0, 200)));

      await page.goto(`http://127.0.0.1:${vite!.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });
      const r = await waitForPageResult<{
        ok: boolean; isolated?: boolean; relayCalls?: number; exit?: number;
        guest?: { body?: string; status?: number; err?: string };
        xhr?: { body?: string; status?: number; ready?: number; impl?: string; err?: string };
        err?: string; rawTail?: string; xhrRawTail?: string;
      }>(page, { timeoutMs: 180_000, pollMs: 1000, label: 'p4a-outbound-relay-browser' });
      // eslint-disable-next-line no-console
      console.log(`[p4a-browser] isolated=${r.isolated} relayCalls=${r.relayCalls} guest=${JSON.stringify(r.guest)} xhr=${JSON.stringify(r.xhr)}`);

      expect(r.ok, `relay path failed: ${JSON.stringify(r).slice(0, 1200)}`).toBe(true);
      // Only the relay can satisfy an unresolvable host.
      expect(r.guest?.body).toBe('BROWSER_RELAY_OK');
      expect(r.relayCalls, 'host relay was never invoked').toBeGreaterThan(0);

      // XMLHttpRequest over the same relay, in the realm that actually has a
      // native XHR to lose to.
      expect(r.xhr, `no XHR result: ${r.xhrRawTail ?? '(none)'}`).toBeTruthy();
      expect(r.xhr?.err, `XHR probe errored: ${JSON.stringify(r.xhr)}`).toBeUndefined();
      // Our implementation, not the Worker's native one — otherwise the
      // request left the guest's own origin and the relay was bypassed.
      expect(r.xhr?.impl, `XHR was not our implementation: ${JSON.stringify(r.xhr)}`).toBe('WcXMLHttpRequest');
      // Only the relay can satisfy an unresolvable host.
      expect(r.xhr?.body).toBe('BROWSER_RELAY_OK');
      expect(r.xhr?.status).toBe(200);
      expect(r.xhr?.ready).toBe(4);
      // Two guest requests, two relay invocations: http.get AND the XHR.
      expect(r.relayCalls, 'XHR did not reach the host relay').toBeGreaterThanOrEqual(2);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
