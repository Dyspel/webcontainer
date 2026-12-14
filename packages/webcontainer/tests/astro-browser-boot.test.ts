/**
 * Astro dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as vite-browser-boot.test.ts. Spawns a real Vite (outer)
 * to serve the demo, opens Chromium via Playwright, loads
 * astro-dev-server-browser.html, waits for the page to report
 * { ok: true } with an Astro ready-banner log tail.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1. Astro cold-start (npm install +
 * vite-based dev server bootstrap) is the long pole; budget 180 s.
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
const TEST_PAGE = 'astro-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/astro-test.zip`)
  && optedIn;

interface ViteCtx {
  proc: ChildProcess;
  port: number;
}

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

describe.skipIf(!enabled)('Astro dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts an Astro project, runs npm install + npm run dev, reaches ready banner', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(220_000);
      ctx.setDefaultNavigationTimeout(30_000);
      const page = await ctx.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          const text = msg.text();
          // Skip benign browser-realm noise that doesn't indicate a
          // test failure. The harness gate scans stderr for the
          // substring "FAIL" (case-sensitive) to detect failed
          // frameworks, so leaking `ERR_FAILED` from Astro's
          // telemetry CORS preflight would false-fail the gate.
          // Astro telemetry is a fire-and-forget POST to
          // https://telemetry.astro.build that the in-kernel fetch
          // path always rejects with a CORS preflight failure (no
          // Access-Control-Allow-Origin in the response). The
          // preflight failure surfaces as both an "Access to fetch"
          // log line AND a "Failed to load resource: net::ERR_FAILED"
          // line; both are noise.
          // Similarly, the module-script MIME-type warning from the
          // initial kernel handoff and Playwright's deprecated-init
          // warning are diagnostic-only.
          if (/telemetry\.astro\.build|ERR_FAILED|Failed to load resource|Failed to load module script|deprecated parameters/i.test(text)) return;
          // eslint-disable-next-line no-console
          console.error(`[browser:${msg.type()}]`, text);
        }
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:pageerror]', err.message);
      });

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const result = await waitForPageResult<{ ok: boolean; astroLogTail?: string; stage?: string; err?: string; httpStatus?: number; bodyLen?: number; containsHtml?: boolean; bodyHead?: string; port?: number; hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number; hmrErrTail?: string; readyBanner?: string; hmrModuleStatus?: number; hmrModuleHasMarker?: boolean; hmrModuleHead?: string; hmrGuestSeesMarker?: boolean | null; hmrGuestLen?: number; hmrGuestRaw?: string; hmrBustStatus?: number; hmrBustHasMarker?: boolean; hmrTraceLines?: string[]; hmrTraceInjected?: string; hmrTraceCounts?: Record<string, number>; astroErrLines?: string[] }>(page, { timeoutMs: 180_000, pollMs: 500, label: 'astro-browser-boot' });
      // Always dump (success OR failure) so we can audit GET / status
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('/tmp/pg-astro-fail.json', JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
      // eslint-disable-next-line no-console
      // P7b boundary discriminator: did the change reach Vite's module graph?
      console.log(`[astro-hmr-trace] injected=${result.hmrTraceInjected} counts=${JSON.stringify(result.hmrTraceCounts ?? {})} lines=${JSON.stringify(result.hmrTraceLines ?? [])}`);
      console.log(`[astro-hmr-bust] status=${result.hmrBustStatus} hasMarker=${result.hmrBustHasMarker}`);
      console.log(`[astro-hmr-guestread] guestSeesMarker=${result.hmrGuestSeesMarker} len=${result.hmrGuestLen} raw=${JSON.stringify((result.hmrGuestRaw ?? '').slice(0, 150))}`);
      console.log(`[astro-hmr-module] status=${result.hmrModuleStatus} hasMarker=${result.hmrModuleHasMarker} head=${JSON.stringify((result.hmrModuleHead ?? '').slice(0, 200))}`);
      console.log(`[astro-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
      // P8a: the runtime ships patches (L8ag/L8an) that convert an SSR error
      // into a 200 carrying an astro-island stub — the exact marker this test
      // asserts. Print the body so a stub can never silently pass as a render.
      console.log(`[astro-ssr-err] ${JSON.stringify(result.astroErrLines ?? [])}`);
      console.log(`[astro-body] ${JSON.stringify((result.bodyHead ?? '').slice(0, 400))}`);
      // HMR probe — reported BEFORE assertions so a failed boot check
      // can't eat the probe data (Issue 2: edit src/pages/index.astro
      // through container.fs, poll GET / for the marker).
      // eslint-disable-next-line no-console
      console.log(`[astro-hmr] ok=${result.hmrOk} ms=${result.hmrMs} lastStatus=${result.hmrLastStatus} errTail=${(result.hmrErrTail ?? '').slice(0, 300)}`);
      // P8a EXIT: edit -> SERVED BYTES, promoted from report-only to a real
      // assertion now that the three stacked runtime defects are fixed
      // (browser-first exports, missing fs.constants O_* flags, CJS dynamic
      // import namespace without `default`). Measured ~1.0s, same as
      // SvelteKit.
      expect(result.hmrOk, `astro HMR failed: ms=${result.hmrMs} lastStatus=${result.hmrLastStatus} errTail=${(result.hmrErrTail ?? '').slice(0, 400)}`).toBe(true);
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1200)}`).toBe(true);
      expect(result.httpStatus, `GET / did not return 200 (got ${result.httpStatus}); bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(200);
      expect(result.containsHtml, `response missing <html (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      // Framework-specific marker: Astro pages render hydrated
      // components as `astro-island` custom elements and the dev-mode
      // toolbar injects other `<astro-*>` elements (e.g.
      // `<astro-dev-toolbar>`). Either substring proves the served HTML
      // came from the Astro renderer, not a generic 200 from an
      // unrelated handler.
      // P8a: the old marker (/astro-island|<astro-/) was satisfied by the
      // L8an ERROR STUB — which is how this row stayed green for months while
      // every SSR render threw. Assert genuine dev-server output, and reject
      // the stub explicitly so a masked failure can never pass again.
      expect(result.bodyHead ?? '', 'body is the L8an/L8ag error stub — SSR is failing behind a fake 200')
        .not.toMatch(/L8a[gn] stub/);
      const astroMarker = /__astro_dev_toolbar__|astro\/dist\/runtime\/client|astro-island/.test(result.bodyHead ?? '');
      expect(astroMarker, `no genuine astro markers in bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(true);
      // Banner asserted from the at-detection snapshot — the rolling
      // 32KB tail gets flooded by HMR-probe watcher lines / error-
      // overlay spam and was flaky by construction.
      expect(result.readyBanner ?? result.astroLogTail ?? '').toMatch(/astro\s+v\d|Local\s+http:\/\/localhost|ready in/i);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
