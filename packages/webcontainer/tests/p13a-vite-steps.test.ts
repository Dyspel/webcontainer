/**
 * P13a — name what the opaque-origin guest actually lacks.
 *
 * `docs/repros/P1c-vite-opaque-isolation.md` records that a full Vite dev
 * server stalls inside the default (opaque-origin `srcdoc`) sandbox, and gives
 * the cause as "SOME part of its bootstrap (dep-scan / config-eval / server
 * bind / internal worker) depends on facilities the opaque origin does not
 * provide". That names no mechanism, and every framework ✓ in PARITY is
 * qualified by it, because all the dev-server rows opt into `same-realm`.
 *
 * Re-running the dev server and watching it go quiet for three minutes is the
 * instrument that produced that non-answer. This asks the question directly
 * instead: boot with NO isolation option — the real default — and enumerate
 * the primitives a dev server needs, reporting every result rather than
 * stopping at the first failure.
 *
 * Deliberately reports successes too. Attributing the stall requires knowing
 * which facilities ARE present, and a list of only-failures invites the same
 * unfalsifiable "something is missing" this test exists to replace.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'vite-isolated-steps-browser.html';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
// Opt-in via WC_RUN_BROWSER_BOOT=1, matching every other browser row.
// Measured 2026-07-31: without it these three P13a rows ran in the plain suite
// alongside 226 other files under vitest's default file parallelism, each
// launching a Chromium, a vite server and a WASM kernel — the same starvation
// that produced the gate flake (docs/repros/P7a-gate-flake.md). One suite run
// in seven failed here on a 180s waitForFunction timeout, the identical
// signature. The gate sets this env, so the gated rows still run there.
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = optedIn && playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`);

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

describe.skipIf(!enabled)('P13a — which Vite startup step stalls in the opaque guest', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('names the Vite startup step that stalls under the default boot', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(240_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<{
        ok: boolean; lastMarker?: string; markers?: string[]; err?: string;
        log?: string[]; installLogTail?: string;
      }>(page, { timeoutMs: 240_000, pollMs: 500, label: 'p13a-vite-steps' });

      // The page's own log carries the host-side readings (what npm install
      // exited with, what the host sees on disk). Printing only `markers` hid
      // them — the same "captured but never shown" mistake as the Nuxt hmrOk.
      // eslint-disable-next-line no-console
      console.log('[P13a page log]', JSON.stringify(r.log ?? [], null, 1).slice(0, 2500));
      // eslint-disable-next-line no-console
      console.log('[P13a npm]', (r.installLogTail ?? '<none>').slice(-800));

      // eslint-disable-next-line no-console
      console.log('[P13a steps] last=', r.lastMarker, '\nall=', JSON.stringify(r.markers ?? [], null, 1));

      // The instrument must have produced markers at all — otherwise this says
      // nothing, which is the failure mode P1c's binary readout had.
      expect(r.markers && r.markers.length, `no markers written: ${JSON.stringify(r).slice(0, 600)}`).toBeTruthy();
      expect(r.markers!.some((m) => m.startsWith('A start')), 'the probe never started').toBe(true);
      expect(
        r.ok,
        `Vite did not reach listening under the DEFAULT isolated boot. ` +
        `Last marker: ${r.lastMarker}. Markers: ${JSON.stringify(r.markers)}`,
      ).toBe(true);
    } finally {
      await browser.close();
    }
  }, 300_000);
});
