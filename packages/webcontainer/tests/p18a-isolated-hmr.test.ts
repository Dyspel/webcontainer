/**
 * P18a — HMR under the DEFAULT isolated boot.
 *
 * Isolated SERVING was proven for 6/7 frameworks in P14c, but every HMR row in
 * this repo boots `same-realm`. So "isolated by default" and "HMR works" have
 * only ever been shown separately — the same asterisk shape that was already
 * found hiding a vacuous green once (P14c: the guest-built previewUrl was
 * `null/_container/<port>/`, the page fetched it as a relative path, and the
 * outer dev server's SPA fallback answered 200 + HTML for all six frameworks).
 *
 * The assertion here is the EDITED MARKER served through the preview URL —
 * not a 200, not "html present". The page also takes a pre-edit baseline so a
 * red result distinguishes "HMR did not update" from "it never served at all",
 * and rejects the outer shell explicitly.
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
const TEST_PAGE = 'isolated-hmr-generic-browser.html';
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

interface HmrResult {
  ok: boolean; fw?: string; port?: number; editPath?: string; editApplied?: boolean;
  hmrOk?: boolean; hmrMs?: number; lastStatus?: number; lastLen?: number;
  shellDetected?: boolean; baselineLen?: number; devLogTail?: string; stage?: string; err?: string;
}

const FRAMEWORKS = ['vite', 'next', 'remix', 'sveltekit', 'astro', 'nuxt', 'qwik'] as const;

describe.skipIf(!enabled)('P18a — HMR under the DEFAULT isolated boot', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  for (const fw of FRAMEWORKS) {
    it(`${fw}: edit is served under the DEFAULT isolated boot`, async (ctx) => {
      if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, args: [] });
      try {
        const bctx = await browser.newContext();
        bctx.setDefaultTimeout(560_000);
        const page = await bctx.newPage();
        page.on('pageerror', (e) => console.error(`[${fw}:pageerror]`, e.message));
        await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=${fw}`, { waitUntil: 'domcontentloaded' });

        const r = await waitForPageResult<HmrResult>(page, { timeoutMs: 540_000, pollMs: 1000, label: `p18a-${fw}` });
        // eslint-disable-next-line no-console
        console.log(`[p18a-${fw}]`, JSON.stringify({
          ok: r.ok, stage: r.stage, hmrOk: r.hmrOk, hmrMs: r.hmrMs, lastStatus: r.lastStatus,
          editApplied: r.editApplied, editPath: r.editPath, baselineLen: r.baselineLen,
          lastLen: r.lastLen, shellDetected: r.shellDetected,
        }));
        // eslint-disable-next-line no-console
        console.log(`[p18a-${fw}] tail`, JSON.stringify((r.devLogTail ?? r.err ?? '').slice(-800)));

        // The edit must have actually changed the file — an unapplied edit
        // makes the marker unservable and reads exactly like a broken HMR.
        expect(r.editApplied, `${fw}: the edit did not modify the file (wrong target/literal?) — editPath=${r.editPath}`).toBe(true);
        expect(r.shellDetected, `${fw}: served the OUTER demo shell — previewUrl was not intercepted`).toBe(false);
        expect(r.ok, `${fw} isolated HMR failed at stage=${r.stage}: ${JSON.stringify(r).slice(0, 800)}`).toBe(true);
      } finally {
        await browser.close();
      }
    }, 600_000);
  }
});
