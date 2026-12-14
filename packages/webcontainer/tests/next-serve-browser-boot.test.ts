/**
 * P11b — `next build` then `next start`: is the production output actually
 * SERVED?
 *
 * B10 closed the build: exit 0, BUILD_ID written, server/ + static/ emitted,
 * full manifest set. But that repro states plainly that "serving that output
 * is not asserted by this test — that would be a separate check." So the
 * PARITY row "production build completes" has never implied that the
 * production server answers a request, and nothing in the suite covered the
 * gap between a directory of artifacts and a working site.
 *
 * This is that separate check. It runs the real `next start` against the real
 * build output and asserts three distinct rendering paths answer 200:
 *   - `/`           static/prerendered page
 *   - `/item/42`    getServerSideProps, i.e. the production server executing
 *                   user code per request
 *   - `/api/hello`  an API route
 *
 * Body assertions REJECT stub and error-page signatures rather than accepting
 * any 200. P9b showed why: four package patches used to convert SSR errors
 * into 200s carrying the very markers the rows asserted, and the Astro row
 * read green for months while every render threw.
 *
 * No launch flag: `next build` drives swc-wasm (55.7MB) through the same
 * synchronous `new WebAssembly.Module` path the dev row does, so this row also
 * exercises the B9 pre-warm and asserts which path served the compile.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 — heavy (webpack + swc-wasm + a production
 * server boot).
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
const TEST_PAGE = 'next-serve-browser.html';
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

interface ServeResult {
  ok: boolean;
  stage?: string;
  buildExit?: number;
  hasBuildId?: boolean;
  port?: number;
  startBanner?: string;
  rootStatus?: number;
  rootBodyHead?: string;
  rootHasNextData?: boolean;
  dynStatus?: number;
  dynHasMarker?: boolean;
  dynBodyHead?: string;
  apiStatus?: number;
  apiBodyHead?: string;
  wasmTrace?: { precompiled: Array<{ path: string; bytes: number; ok: boolean }>; served: number; missed: number } | null;
  startErr?: string;
  serverErrLines?: string[];
  exitSuppress?: string[];
  serverLogHead?: string;
  serverLogTail?: string;
  buildLogTail?: string;
  err?: string;
}

describe.skipIf(!enabled)('Next.js production build is SERVED by next start (P11b)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('builds, starts the production server, and serves static + SSR + API routes', async (ctx) => {
    if (!enabled) {
      ctx.skip('needs WC_RUN_BROWSER_BOOT=1, playwright, and the next-test fixture');
      return;
    }
    const { chromium } = await import('playwright');
    // DEFAULT args — B9's flag is retired. Absence is asserted, not assumed.
    const launchArgs: string[] = [];
    expect(
      launchArgs.some((a) => a.includes('WebAssemblyUnlimitedSyncCompilation')),
      'B9: the production path must work in a STOCK browser too',
    ).toBe(false);
    const browser = await chromium.launch({ headless: true, args: launchArgs });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(920_000);
      const page = await bctx.newPage();
      page.on('crash', () => console.error('[browser] PAGE CRASHED'));
      page.on('console', (m) => { if (m.type() === 'error') console.error('[browser:error]', m.text()); });
      page.on('pageerror', (e) => console.error('[browser:pageerror]', e.message));
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<ServeResult>(page, {
        timeoutMs: 600_000, pollMs: 1000, label: 'next-serve-browser-boot',
      });
      // eslint-disable-next-line no-console
      console.log('[next-serve]', JSON.stringify({
        ok: r.ok, stage: r.stage, buildExit: r.buildExit, hasBuildId: r.hasBuildId,
        port: r.port, startBanner: r.startBanner,
        rootStatus: r.rootStatus, dynStatus: r.dynStatus, apiStatus: r.apiStatus,
        wasmTrace: r.wasmTrace,
      }));
      // The server's own output is the only thing that can explain a 503 from
      // a server that printed a ready banner — print it unconditionally, not
      // just on the success path.
      // eslint-disable-next-line no-console
      console.log('[next-serve startErr]', (r.startErr ?? '<none>').slice(0, 2500));
      // eslint-disable-next-line no-console
      console.log('[next-serve exit-suppress]', JSON.stringify(r.exitSuppress ?? [], null, 1).slice(0, 1200));

      // Build must have produced output at all — otherwise the serve question
      // is moot and the failure belongs to B10, not here.
      expect(r.buildExit, `next build failed; log=${(r.buildLogTail ?? '').slice(-1200)}`).toBe(0);
      expect(r.hasBuildId, 'no BUILD_ID — nothing to serve').toBe(true);

      // The production server came up.
      expect(r.port, `next start never opened a port; log=${(r.serverLogTail ?? '').slice(-1200)}`).toBeGreaterThan(0);

      // Stub/error-page guard BEFORE the status checks, so a 200 carrying an
      // error page can never read as a pass (the P9b lesson).
      const bodies = [r.rootBodyHead ?? '', r.dynBodyHead ?? ''];
      for (const b of bodies) {
        expect(b, 'served body is a Next error page, not a render')
          .not.toMatch(/Application error: a server-side exception|Internal Server Error|__NEXT_DATA__[^]*"err":/);
        expect(b, 'served body carries a stub signature').not.toMatch(/L8a[fghn] stub|stub html/);
      }

      expect(r.rootStatus, `GET / -> ${r.rootStatus}; body=${(r.rootBodyHead ?? '').slice(0, 300)}`).toBe(200);
      expect(r.rootHasNextData, 'served / is not Next-rendered HTML (no __NEXT_DATA__ or /_next/)').toBe(true);

      expect(r.dynStatus, `GET /item/42 -> ${r.dynStatus}`).toBe(200);
      expect(r.dynHasMarker, `production getServerSideProps did not render; body=${(r.dynBodyHead ?? '').slice(0, 300)}`).toBe(true);

      expect(r.apiStatus, `GET /api/hello -> ${r.apiStatus}`).toBe(200);
      expect(r.apiBodyHead ?? '', 'API route body missing handler JSON').toContain('"hello":"webcontainer"');

      // And name the compile path, exactly as the dev row does.
      expect(r.wasmTrace, 'wasm pre-compile shim never installed').not.toBeNull();
      const swc = (r.wasmTrace?.precompiled ?? []).filter((p) => p.path.includes('swc-wasm') && p.ok);
      expect(swc.length, `swc-wasm never pre-compiled; trace=${JSON.stringify(r.wasmTrace)}`).toBeGreaterThan(0);
      expect(
        swc.some((p) => p.bytes > 8 * 1024 * 1024),
        `pre-compiled swc binary is under the ceiling — would pass without the fix; trace=${JSON.stringify(r.wasmTrace)}`,
      ).toBe(true);
      expect(r.wasmTrace?.served ?? 0, 'no oversized sync compile served from cache').toBeGreaterThan(0);

      expect(r.ok, `serve failed: ${JSON.stringify(r).slice(0, 1600)}`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 900_000);
});
