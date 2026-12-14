/**
 * P28c — WebSocket-upgrade forwarding under the DEFAULT isolated boot.
 *
 * `docs/PARITY-CONTRACT.md` records WS-upgrade preview routing as `~` ("not
 * forwarded over RPC — a live duplex peer can't ride request/response") and
 * nothing had ever measured it. Same-realm WS upgrade IS tested
 * (`sw-bridge-ws-upgrade.test.ts`), so this is the isolated half of that
 * differential.
 *
 * DEDICATED row on purpose. In P27c this probe was bolted onto the gated
 * `p13a-isolated-dev-server` row and reddened it at an assertion that runs
 * strictly earlier — the instrument perturbed the subject. Nothing gated is
 * touched here, and this file is deliberately NOT in `scripts/gate-matrix.mjs`:
 * the gate is for rows the docs claim WORK, and WS forwarding is claimed `~`.
 *
 * The row asserts only that the measurement COMPLETED (HTTP proved the preview
 * transport, and the upgrade reached a terminal state). It does not assert that
 * WS works — that would be claiming a capability we do not have.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'ws-isolation-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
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

interface WsResult {
  ok: boolean; httpStatus?: number; httpBody?: string; wsOutcome?: string;
  wsCode?: number | null; wsReason?: string | null; upgradeSeenByGuest?: boolean;
  shellDetected?: boolean; httpAttempts?: number;
  srvOut?: string; stage?: string; err?: string;
}

describe.skipIf(!enabled)('P28c — WebSocket upgrade under isolation', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) { vite.proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 200)); } });

  it('measures the upgrade outcome through the preview URL', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(280_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[p28c:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<WsResult>(page, { timeoutMs: 260_000, pollMs: 1000, label: 'p28c-ws' });
      // eslint-disable-next-line no-console
      console.log('[p28c-ws]', JSON.stringify(r).slice(0, 900));

      expect(r.ok, `measurement did not complete: ${JSON.stringify(r).slice(0, 500)}`).toBe(true);
      // The preview transport itself must work, or the WS reading means nothing.
      expect(r.httpStatus, 'preview HTTP did not return 200 — WS result would be unattributable').toBe(200);
      // A 200 is not enough: the outer demo server SPA-fallbacks its own
      // index.html for any path, so the first run got 200 + the shell while
      // the SW had not taken over. Without this the WS timeout below would be
      // attributed to WS forwarding when the preview never reached the guest.
      expect(
        (r as unknown as { shellDetected?: boolean }).shellDetected,
        'preview served the OUTER demo shell — nothing intercepted it',
      ).toBe(false);
      // And the upgrade must have reached SOME terminal state, never silence.
      expect(
        ['open', 'error', 'close', 'threw', 'timeout-15s'],
        `unrecognised ws outcome: ${r.wsOutcome}`,
      ).toContain(r.wsOutcome);
    } finally {
      await browser.close();
    }
  }, 300_000);
});
