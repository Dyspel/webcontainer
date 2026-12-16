/**
 * P14c — dev servers under the DEFAULT isolated boot, per framework.
 *
 * Only Vite was ever proven isolated (p13a-isolated-dev-server); every other
 * framework ✓ in PARITY carries the same-realm asterisk. Each case here calls
 * `WebContainer.boot()` with NO isolation option and requires a real GET / →
 * 200 with HTML through the preview URL.
 *
 * One test per framework so a red names its framework and its stage (the page
 * reports the dev-log tail at every stage). Rows that prove green get added to
 * the gate; rows that stay red get a repro in docs/repros/ naming the measured
 * mechanism — per the gate's rule 3, a red row is never gated.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 (browser row; see P7a for why unconditional
 * browser rows starve the plain suite).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'isolated-dev-generic-browser.html';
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
async function tearDownVite(ctx: ViteCtx): Promise<void> { ctx.proc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 200)); }

interface IsoResult {
  ok: boolean; fw?: string; port?: number; previewUrl?: string; httpStatus?: number;
  bodyLen?: number; bodyHead?: string; devLogTail?: string; stage?: string; err?: string;
}

const FRAMEWORKS = ['next', 'astro', 'remix', 'sveltekit', 'nuxt', 'qwik'] as const;

describe.skipIf(!enabled)('P14c — dev servers under the DEFAULT isolated boot', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  for (const fw of FRAMEWORKS) {
    // astro went GREEN in P26c: under isolation the pre-provided esbuild was
    // initialized with worker:false, which succeeds and then never settles a
    // single transform/build — the vite:invoke timeout. worker:true fixes it.
    const runner = it;
    runner(`${fw}: boots ISOLATED and serves GET / -> 200`, async (ctx) => {
      if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
      // nuxt's 200 here came from the L8ae/L8ao stub page, removed 2026-12-16;
      // nuxt does not serve its page in either boot (nuxt-browser-boot.test.ts
      // asserts the gap). Matrix: nuxt "Isolated serve" is red.
      if (fw === 'nuxt') { ctx.skip('known gap: nuxt does not render its page (docs/CAPABILITY-MATRIX.md)'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, args: [] });
      try {
        const bctx = await browser.newContext();
        bctx.setDefaultTimeout(560_000);
        const page = await bctx.newPage();
        page.on('pageerror', (e) => console.error(`[${fw}:pageerror]`, e.message));
        await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=${fw}`, { waitUntil: 'domcontentloaded' });

        const r = await waitForPageResult<IsoResult>(page, { timeoutMs: 540_000, pollMs: 1000, label: `p14c-${fw}` });
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}]`, JSON.stringify({
          ok: r.ok, stage: r.stage, port: r.port, httpStatus: r.httpStatus, bodyLen: r.bodyLen,
          shellDetected: (r as Record<string, unknown>).shellDetected,
          markerFound: (r as Record<string, unknown>).markerFound,
          swController: (r as Record<string, unknown>).swController,
        }));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] bodyHead`, JSON.stringify((((r as Record<string, unknown>).bodyHead as string) ?? '').slice(0, 300)));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] tail`, JSON.stringify((r.devLogTail ?? r.err ?? '').slice(-900)));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] patches`, JSON.stringify((r as Record<string, unknown>).patchLines ?? '<absent>').slice(0, 1600));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] invoke`, JSON.stringify((r as Record<string, unknown>).invokeLines ?? '<absent>').slice(0, 2000));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] esbBoot`, JSON.stringify((r as Record<string, unknown>).esbBootLines ?? '<absent>').slice(0, 1200));
        // eslint-disable-next-line no-console
        console.log(`[p14c-${fw}] esb`, JSON.stringify({ mod: (r as Record<string, unknown>).modEvalCount, esb: (r as Record<string, unknown>).esbSummary }).slice(0, 1400));

        expect(r.ok, `${fw} under DEFAULT isolated boot failed at stage=${r.stage}: ${JSON.stringify(r).slice(0, 900)}`).toBe(true);
        expect(r.httpStatus, `${fw}: preview GET did not return 200`).toBe(200);
      } finally {
        await browser.close();
      }
    }, 600_000);
  }
});
