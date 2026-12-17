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
const TEST_PAGE = 'isolated-capability-probe.html';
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

describe.skipIf(!enabled)('P13a — opaque-origin guest capability surface', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('enumerates what the DEFAULT isolated guest can and cannot do', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(180_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<{
        ok: boolean; exit?: number; caps?: Record<string, unknown>; probeLog?: string; err?: string;
      }>(page, { timeoutMs: 180_000, pollMs: 500, label: 'p13a-isolated-capability' });

      // eslint-disable-next-line no-console
      console.log('[P13a caps]', JSON.stringify(r.caps ?? { err: r.err, probeLog: r.probeLog }, null, 1));

      expect(r.ok, `probe did not complete: ${JSON.stringify(r).slice(0, 900)}`).toBe(true);
      const caps = r.caps as Record<string, unknown>;

      // The probe is only meaningful if it really ran in the isolated guest.
      expect(caps.insideIsolatedRuntime, 'not actually inside the isolated runtime — the probe would be measuring same-realm').toBe(true);

      // Everything below is REPORTED, not asserted: the point is to produce the
      // attribution P1c lacks. The one hard assertion is that we got a full
      // reading, so a partial result can never be mistaken for a finding.
      for (const key of [
        'locationHref', 'origin', 'isSecureContext',
        'newURL_relative_vs_location', 'newURL_relative_vs_origin',
        'documentBaseURI', 'newURL_relative_vs_baseURI',
        'hasWorker', 'blobURL', 'newWorkerBlob',
        'hasSharedArrayBuffer', 'crossOriginIsolated',
        'cryptoSubtle', 'randomUUID', 'hasServiceWorker',
        'esbuildProvided', 'wasmCompileSync8k',
      ]) {
        expect(caps, `capability '${key}' missing from the reading`).toHaveProperty(key);
      }

      // Asserted, not just reported: the demo host serves COOP/COEP, and the
      // iframe delegates cross-origin isolation to the guest. Without the
      // delegation an opaque origin never gets it (the policy's default
      // allowlist is 'self'), so the guest had no SharedArrayBuffer — no real
      // threads, no threaded wasm such as rolldown (measured 2026-12-17).
      expect(caps.crossOriginIsolated, 'guest is not cross-origin isolated').toBe(true);
      expect(caps.hasSharedArrayBuffer).toBe('function');
    } finally {
      await browser.close();
    }
  }, 300_000);
});
