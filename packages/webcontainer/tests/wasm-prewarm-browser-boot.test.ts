/**
 * P11a — does the B9 pre-warm actually work in a browser, end to end?
 *
 * WHY A SEPARATE ROW. The Next row is the goal's exit, but it is a ~15 minute
 * end-to-end run that dies before it can report anything about the pre-warm.
 * Two consecutive runs failed identically with `cacheWriteStream.close is not
 * a function` inside Next's downloadWasmSwc fallback, and neither could
 * distinguish "the pre-warm never fired" from "the pre-warm fired and Next
 * broke elsewhere". That is a bad instrument: 30 minutes spent, nothing
 * learned.
 *
 * This row probes the mechanism directly and in seconds. It builds a package
 * shaped exactly like wasm-bindgen's nodejs target — a >8MB `.wasm` beside an
 * index.js whose module body performs a SYNCHRONOUS
 * `new WebAssembly.Module(readFileSync(...))` — then dynamic-imports it from
 * guest code and reports whether the constructor threw.
 *
 * It launches with DEFAULT args, so without a working pre-warm the import MUST
 * fail with RangeError. The row is only worth having because it can fail that
 * way, and its failure names the reason: the trace reports which package dirs
 * were probed, what was pre-compiled, and how many oversized sync compiles
 * were served from cache versus missed.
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
const TEST_PAGE = 'wasm-prewarm-browser.html';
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

interface Trace {
  precompiled: Array<{ path: string; bytes: number; ok: boolean }>;
  served: number;
  missed: number;
  attempted: Array<{ spec: string; root: string; found: number }>;
}
interface ProbeResult {
  ok: boolean;
  exit?: number;
  probe?: {
    imported?: boolean;
    size?: number | null;
    isModule?: boolean | null;
    errName?: string;
    errMsg?: string;
    trace?: Trace | null;
  } | null;
  hostTrace?: Trace | null;
  procLogTail?: string;
  err?: string;
}

describe.skipIf(!enabled)('B9 pre-warm works in a stock browser (P11a)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('a >8MB synchronous WebAssembly.Module succeeds with no launch flag', async (ctx) => {
    if (!enabled) {
      ctx.skip('needs WC_RUN_BROWSER_BOOT=1, playwright, and the probe page');
      return;
    }
    const { chromium } = await import('playwright');
    const launchArgs: string[] = [];
    expect(
      launchArgs.some((a) => a.includes('WebAssemblyUnlimitedSyncCompilation')),
      'the whole point is a STOCK browser — the flag must not be passed',
    ).toBe(false);
    const browser = await chromium.launch({ headless: true, args: launchArgs });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(240_000);
      const page = await bctx.newPage();
      page.on('crash', () => console.error('[browser] PAGE CRASHED'));
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<ProbeResult>(page, {
        timeoutMs: 240_000, pollMs: 500, label: 'wasm-prewarm-browser',
      });
      // eslint-disable-next-line no-console
      console.log('[wasm-prewarm]', JSON.stringify(r, null, 2).slice(0, 4000));

      const trace = r.probe?.trace ?? r.hostTrace ?? null;
      expect(trace, 'no wasm trace at all — the shim never installed in the guest realm').not.toBeNull();

      // Name the failure precisely when the import threw.
      if (r.probe?.imported !== true) {
        const attempted = JSON.stringify(trace?.attempted ?? []);
        const pre = JSON.stringify(trace?.precompiled ?? []);
        throw new Error(
          `import threw ${r.probe?.errName}: ${r.probe?.errMsg}\n` +
          `  attempted roots = ${attempted}\n` +
          `  precompiled     = ${pre}\n` +
          `  served=${trace?.served} missed=${trace?.missed}`,
        );
      }

      expect(r.probe?.isModule, 'the cached object is not a WebAssembly.Module').toBe(true);
      expect(
        (trace!.precompiled ?? []).some((p) => p.ok && p.bytes > 8 * 1024 * 1024),
        `nothing over the 8MB ceiling was pre-compiled; trace=${JSON.stringify(trace)}`,
      ).toBe(true);
      expect(
        trace!.served,
        `no oversized sync compile was served from cache; trace=${JSON.stringify(trace)}`,
      ).toBeGreaterThan(0);
      expect(r.ok, `probe failed: ${JSON.stringify(r).slice(0, 1200)}`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 300_000);
});
