/**
 * SvelteKit PRODUCTION BUILD end-to-end in a real browser tab (P3c).
 *
 * Companion to sveltekit-browser-boot.test.ts (dev server + HMR). Drives
 * `npx vite build` on the committed sveltekit-test.zip fixture through the
 * framework-build-browser.html harness (?fw=sveltekit), with
 * @rollup/wasm-node provisioned (B7). COMPLETION bar: the build process
 * exits 0 AND emits output — not merely "an output dir appeared", which is
 * the trap B14 documents (`.svelte-kit/output/*` emits, then post-build
 * analysis crashes with "Cannot use import statement outside a module").
 *
 * While B14 stands this test FAILS with that signature — it is the
 * red/green tracker for the B14 fix, run opt-in so the default suite stays
 * honest. Opt-in via WC_RUN_BROWSER_BOOT=1 (heavy: install + rollup bundle).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'framework-build-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn
  && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/sveltekit-test.zip`);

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

describe.skipIf(!enabled)('sveltekit production build inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('provisions @rollup/wasm-node, runs vite build, and the build COMPLETES (exit 0 + output)', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({
      headless: true,
      args: [
        '--enable-features=WebAssemblyUnlimitedSyncCompilation',
        '--js-flags=--max-old-space-size=4096',
        '--disable-dev-shm-usage',
      ],
    });
    try {
      const page = await (await browser.newContext()).newPage();
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.error(`[browser:${m.type()}]`, m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      page.on('crash', () => console.error('[browser:CRASH] page crashed (likely OOM during build)'));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=sveltekit`, { waitUntil: 'domcontentloaded' });
      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result'); if (!el) return null;
        try { const p = JSON.parse(el.textContent ?? ''); return (p && 'ok' in p) ? p : null; } catch { return null; }
      }, undefined, { timeout: 560_000, polling: 1000 });
      const r = await handle.jsonValue() as {
        ok: boolean; buildExit?: number | null; outs?: Record<string, number>;
        buildErrored?: boolean; wasmNodePresent?: boolean; buildTail?: string;
      };
      // eslint-disable-next-line no-console
      console.log(`[sveltekit-build] exit=${r.buildExit} errored=${r.buildErrored} outs=${JSON.stringify(r.outs)}`);
      expect(
        r.ok,
        `sveltekit build did not complete (B14?): exit=${r.buildExit} outs=${JSON.stringify(r.outs)}\nbuildTail:\n${(r.buildTail ?? '').slice(-2400)}`
      ).toBe(true);
      expect(r.buildExit, 'build process did not exit 0').toBe(0);
      // Client bundle must be real (server output alone predates the B14 wall).
      expect(
        (r.outs?.['.svelte-kit/output/client'] ?? -1) > 0,
        `.svelte-kit/output/client empty: ${JSON.stringify(r.outs)}`
      ).toBe(true);
    } finally {
      await browser.close();
    }
  }, 620_000);
});
