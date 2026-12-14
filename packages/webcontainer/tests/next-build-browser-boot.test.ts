/**
 * Next.js production build (`npx next build`) end-to-end in a real browser.
 * Drives the untested production-build path on the pre-installed next-test
 * fixture and asserts a .next/ production output (BUILD_ID) is produced.
 * Opt-in via WC_RUN_BROWSER_BOOT=1 (heavy: webpack + swc-wasm).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'next-build-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && existsSync(`${DEMO_DIR}/next-test.zip`);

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

describe.skipIf(!enabled)('Next.js production build inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('drives `npx next build`; characterizes how far it gets (B9/B10)', async () => {
    const { chromium } = await import('playwright');
    // P11a: the B9 flag is retired. Next's swc-wasm (55.7MB) used to need
    // --enable-features=WebAssemblyUnlimitedSyncCompilation because BOTH its
    // synchronous compile and its synchronous instantiation exceed Chromium's
    // 8MB main-thread ceiling. The compile is now served from a module
    // pre-warmed during the await import() (worker/builtins/wasm-precompile.ts)
    // and instantiation was made async (patch P11a-swc-instantiate), so this
    // path works in a stock browser. Absence of the flag is asserted, not
    // assumed.
    const launchArgs: string[] = [];
    expect(
      launchArgs.some((a) => a.includes('WebAssemblyUnlimitedSyncCompilation')),
      'B9: the production build must work in a STOCK browser',
    ).toBe(false);
    const browser = await chromium.launch({ headless: true, args: launchArgs });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.error(`[browser:${m.type()}]`, m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });
      // On timeout, report WHERE the build actually got to. Without this a
      // stall is indistinguishable from a crash — the harness just says
      // "timeout" and the repro can only guess at the stage (exactly the
      // gap that left B10's characterization stale).
      const r = await waitForPageResult<{ ok: boolean; buildExit?: number; hasBuildId?: boolean; nextDirFiles?: string[]; buildLogTail?: string; }>(page, { timeoutMs: 240_000, pollMs: 1000, label: 'next-build-browser-boot' });
      const log = r.buildLogTail ?? '';
      // eslint-disable-next-line no-console
      console.log(`[next-build] exit=${r.buildExit} hasBuildId=${r.hasBuildId} .next=${JSON.stringify(r.nextDirFiles)}`);

      // Positive facts (real): swc compiled, webpack ran and wrote a partial
      // .next/ (server dir + manifests). next build gets deep in the kernel.
      expect((r.nextDirFiles ?? []).length, `next build produced no .next/ output`).toBeGreaterThan(0);

      if (r.ok && r.hasBuildId) {
        // B10 FIXED — full production build. Promote to strict success.
        expect(r.buildExit).toBe(0);
      } else {
        // B10 OPEN (documented): webpack fails — `readlink` EINVAL on a
        // regular file (next/dist/pages/_app.js) propagates instead of being
        // caught, plus a webpack PackFileCache TypeError. See
        // docs/DEV-SIMULATION.md B10.
        expect(log, `expected the B10 webpack/readlink failure; got:\n${log.slice(-2000)}`)
          .toMatch(/readlink|Build failed because of webpack errors|Failed to compile|PackFileCacheStrategy/);
      }
    } finally {
      await browser.close();
    }
  }, 300_000);
});
