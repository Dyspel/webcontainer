/**
 * Next.js dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as nuxt/remix/sveltekit browser-boot tests. Spawns outer
 * Vite to serve the demo, opens Chromium via Playwright, loads
 * next-dev-server-browser.html, waits for { ok: true } with a
 * dev-server ready-banner log tail.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1.
 *
 * Note: demo/reference/next-test.zip is a minimal fixture (package.json +
 * pages/index.js, no node_modules). The kernel runs `npm install`
 * before `npm run dev`. First failure capture intentionally exercises
 * the install path under our runtime, surfacing any L8-style traces
 * via the diagnostic infrastructure (uncaught[N], exit-suppress[N],
 * wc-patches, console-error-arg-shape) into /tmp/pg3-next-fail.json.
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
// WC_NEXT_DEEP=app|1 routes this suite through the deep probes using
// the ONLY launcher proven to boot the page (the standalone playwright
// runner stalls after 'npm run dev' — docs/NEXT-APP-ROUTER-OOM round 7).
// Deep runs stream [flow]/[deep-final] breadcrumbs to WC_DEEP_FLOW_LOG.
const DEEP_MODE = process.env.WC_NEXT_DEEP ?? '';
const DEEP_QS = ''; // deep mode injected via init script — URL variants stall boot (see harness comment)
const DEEP_FLOW_LOG = process.env.WC_DEEP_FLOW_LOG ?? '/tmp/wc-next-deep-flow.log';
const deepBreadcrumbs: string[] = [];
const TEST_PAGE = 'next-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
// Real gate is "do we have the moving parts to run a browser test."
// The earlier WC_RUN_BROWSER_BOOT=1 opt-in only existed so an
// unsuspecting `npx vitest run` wouldn't spawn Playwright; now the
// framework-boot harness specifically targets this test by name
// (vitest.config.mjs narrows `include` to this file when `-t next`
// / `-t nextjs` is passed), so we let it run whenever the
// prerequisites are on disk.
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/next-test.zip`);

interface ViteCtx { proc: ChildProcess; port: number }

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

// Title intentionally contains both "next" and "nextjs" so vitest's
// `-t next` and `-t nextjs` test-name filters (both registered in
// vitest.config.mjs FRAMEWORK_BOOT_FILES) match this describe block.
// Without the bare "nextjs" substring, `-t nextjs` narrows include to
// this file but then skips every test inside because the regex
// "nextjs" does not match "next.js" (the dot breaks the substring).
describe.skipIf(!enabled)('nextjs / next.js dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a Next.js project, runs npm install + npm run dev', async () => {
    const { chromium } = await import('playwright');
    // P11a: this row used to launch with
    // --enable-features=WebAssemblyUnlimitedSyncCompilation, which lifted
    // Chromium's 8MB sync-compile ceiling so Next's swc-wasm-nodejs (55.7MB)
    // could load via `new WebAssembly.Module(bytes)`. No stock browser has
    // that flag, so the row proved Next worked only in a non-default browser.
    //
    // The flag is now GONE and its absence is asserted below. The oversized
    // compile is instead served from a module pre-compiled during the
    // `await import()` that loads the package (worker/builtins/wasm-precompile.ts).
    // WC_DEEP_PROF=1: V8 sampling profiler (works while the main
    // thread is pegged — the only profiler that does).
    const profArgs = process.env.WC_DEEP_PROF === '1'
      ? [`--js-flags=--prof --logfile=${process.env.WC_PROF_DIR ?? '/tmp'}/v8-%p.log --no-logfile-per-isolate`, '--no-sandbox']
      : [];
    const launchArgs = [...profArgs];
    expect(
      launchArgs.some((a) => a.includes('WebAssemblyUnlimitedSyncCompilation')),
      'B9: this row must prove Next boots in a STOCK browser — the flag must not be passed',
    ).toBe(false);
    const browser = await chromium.launch({
      headless: true,
      args: launchArgs,
    });
    // Hoisted so the finally's trail-pull can reach the page.
    let pageRef: import('playwright').Page | null = null;
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(920_000);
      ctx.setDefaultNavigationTimeout(30_000);
      const page = await ctx.newPage();
      pageRef = page;
      // Crash visibility: without this, waitForFunction waits out its
      // full budget against a DEAD page — rounds 7-8 misread crashed
      // deep runs as boot stalls for a whole day of investigation.
      page.on('crash', () => {
        deepBreadcrumbs.push(`trail ${Date.now()} !!! PAGE CRASHED`);
        // eslint-disable-next-line no-console
        console.error('[nextjs-boot] PAGE CRASHED');
      });
      page.on('console', (msg) => {
        if (DEEP_MODE && process.env.WC_DEEP_NOLOG !== '1') {
          // In-memory only — AND gated: even buffered, calling
          // msg.text() on EVERY console message forces CDP arg
          // serialization against the page and stalls the boot
          // (round-8: the 'deepProbes stalls boot' matrix collapsed
          // to THIS handler once the accidentally-dropped NOLOG gate
          // was restored). Default deep runs: NOLOG.
          const t = msg.text();
          if (/\[flow\]|\[deep-final\]|\[stderr-fw\]|\[trace-fw\]|\[wc-fs-vol\]|\[esbuild-recycle\]/.test(t)) {
            deepBreadcrumbs.push(`${Date.now()} ${t.slice(0, 400)}`);
          }
        }
        if (msg.type() === 'error' || msg.type() === 'warning') {
          const text = msg.text();
          // Suppress benign CORS/network noise from npm-install probing
          // the public registry from inside the page (npm tries optional
          // deps like @swc/legacy-helpers and a next/dist-tags freshness
          // check; both are blocked by browser CORS but the install
          // recovers and completes inside the WebContainer). These
          // messages contain the substring "FAILED" / "Failed", which
          // trips the harness-level `! grep -E FAIL` gate even though
          // nothing in the test actually failed.
          if (
            text.includes('Access to fetch')
            || text.includes('net::ERR_FAILED')
            || text.includes('Failed to load resource')
          ) return;
          // eslint-disable-next-line no-console
          console.error(`[browser:${msg.type()}]`, text);
        }
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:pageerror]', err.message);
      });

      // Activate WC_DEBUG_RENDER before navigation so trace lines fire.
      if (DEEP_MODE) {
        await page.addInitScript((mode) => {
          (globalThis as { __WC_DEEP?: string }).__WC_DEEP = mode;
        }, DEEP_MODE);
      }
      await page.addInitScript(() => {
        (globalThis as { __wc_debug_render?: boolean }).__wc_debug_render = true;
      });

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}${DEEP_QS}`, { waitUntil: 'domcontentloaded' });

      const result = await waitForPageResult<{
        ok: boolean;
        devLogTail?: string;
        readyBanner?: string;
        stage?: string;
        err?: string;
        importantTrace?: string[];
        port?: number;
        httpStatus?: number;
        bodyLen?: number;
        containsHtml?: boolean;
        bodyHead?: string;
        dynStatus?: number;
        dynHasMarker?: boolean;
        apiStatus?: number;
        apiBodyHead?: string;
        appStatus?: number;
        hmrOk?: boolean;
        hmrErrMsg?: string;
      }>(page, { timeoutMs: 900_000, pollMs: 500, label: 'nextjs-browser-boot' });
      // Always dump (success OR failure) so we can audit GET / status.
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('/tmp/pg3-next-fail.json', JSON.stringify(result, null, 2));
        if (DEEP_MODE && deepBreadcrumbs.length) {
          try { fs.writeFileSync(DEEP_FLOW_LOG, deepBreadcrumbs.join('\n') + '\n'); } catch { /* ignore */ }
        }
        if (!result.ok) {
          // eslint-disable-next-line no-console
          console.error('[pg3-next-fail] /tmp/pg3-next-fail.json written');
        }
      } catch { /* ignore */ }
      // eslint-disable-next-line no-console
      console.log(`[nextjs-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
      // P9b: reject stub signatures. The L8af/L8ag/L8ah/L8an patches used to
      // turn SSR errors into 200s carrying the very markers these rows assert
      // — that is how the Astro row read green for months while every render
      // threw. The patches are deleted; this guard makes their return
      // impossible to miss.
      expect(result.bodyHead ?? '', 'body is an SSR-error stub, not a real render')
        .not.toMatch(/L8a[fghn] stub|Astro starting\.\.\.|stub html/);
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 1800)}`).toBe(true);

      // P11a/B9: prove WHICH path made the 55.7MB sync compile legal. A green
      // row on its own cannot distinguish "the pre-warm worked" from "the flag
      // was still being passed" — and the flag is the thing being retired
      // here, so the mechanism has to be named, not inferred.
      const wasm = await page.evaluate(() => {
        const t = (globalThis as unknown as {
          __wc_wasmTrace?: { precompiled: Array<{ path: string; bytes: number; ok: boolean }>; served: number; missed: number };
        }).__wc_wasmTrace;
        return t ? { precompiled: t.precompiled, served: t.served, missed: t.missed } : null;
      });
      // eslint-disable-next-line no-console
      console.log('[nextjs-b9] wasm trace:', JSON.stringify(wasm));
      expect(wasm, 'the wasm pre-compile shim never installed in the guest realm').not.toBeNull();
      const swc = (wasm!.precompiled ?? []).filter((p) => p.path.includes('swc-wasm') && p.ok);
      expect(
        swc.length,
        `swc-wasm was never pre-compiled; trace=${JSON.stringify(wasm)}`,
      ).toBeGreaterThan(0);
      expect(
        swc.some((p) => p.bytes > 8 * 1024 * 1024),
        `the pre-compiled swc binary is not over the 8MB ceiling — this row would pass without the fix; trace=${JSON.stringify(wasm)}`,
      ).toBe(true);
      expect(
        wasm!.served,
        `no oversized sync compile was served from cache; trace=${JSON.stringify(wasm)}`,
      ).toBeGreaterThan(0);
      // readyBanner is the *captured* line that triggered ready=true in
      // the page. devLogTail rolls past it (Next's module-load spam
      // is much larger than 32k), so we assert on the snapshot field
      // instead.
      expect(result.readyBanner ?? '', `next dev did not print a ready banner`).toMatch(/Ready in|Local:\s+http|Next\.?js\s+\d/i);
      expect(result.httpStatus, `GET / did not return 200 (got ${result.httpStatus}); bodyHead=${(result.bodyHead ?? '').slice(0, 400)}`).toBe(200);
      expect(result.containsHtml, `response missing <html (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      // Framework-specific marker: every Next.js page embeds a
      // `<script id="__NEXT_DATA__">` payload, and asset URLs all live
      // under `/_next/`. Either substring proves the served HTML came
      // from the Next.js renderer, not a generic 200 from an unrelated
      // handler.
      const nextMarker = /__NEXT_DATA__|_next\//.test(result.bodyHead ?? '');
      expect(nextMarker, `next marker missing (no '__NEXT_DATA__' or '_next/' in bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      // Dynamic SSR route (pages/item/[id].js + getServerSideProps) is part
      // of the verified surface: routed to /item/[id], 200, props rendered.
      expect(result.dynStatus, `GET /item/42 did not return 200 (got ${result.dynStatus})`).toBe(200);
      expect(result.dynHasMarker, 'dynamic route body missing item-42 marker').toBe(true);
      // API routes are part of the verified surface (fixed by the live
      // require.cache registry + StringDecoder legacy-call + stream
      // flow-mode kernel fixes).
      expect(result.apiStatus, `GET /api/hello did not return 200 (got ${result.apiStatus}); body=${(result.apiBodyHead ?? '').slice(0, 200)}`).toBe(200);
      expect(result.apiBodyHead ?? '', 'API route body missing handler JSON').toContain('"hello":"webcontainer"');
      // App router + HMR are part of the verified surface (opendir,
      // vm globalThis, AST-precise import rewrite, bridge-mtime fixes).
      expect(result.appStatus, `GET /about did not return 200 (got ${result.appStatus}); err=${result.appErrMsg}`).toBe(200);
      expect(result.appHasMarker, 'app-router body missing about-app-router marker').toBe(true);
      expect(result.hmrOk, `HMR edit did not propagate (lastStatus=${result.hmrLastStatus} err=${result.hmrErrMsg})`).toBe(true);
    } finally {
      // B9/P11a: pull the wasm trace even when the row TIMED OUT. Two
      // 15-minute runs were spent unable to tell "the pre-warm never fired"
      // from "the pre-warm fired and Next broke elsewhere", because the
      // trace was only read on the success path. A stalled run's trace is
      // exactly the evidence needed, so it must survive failure.
      if (pageRef) {
        try {
          const t = await Promise.race([
            pageRef.evaluate(() => (globalThis as {
              __wc_wasmTrace?: { precompiled: unknown[]; served: number; missed: number; attempted: unknown[] };
            }).__wc_wasmTrace ?? null),
            new Promise<null>((res) => setTimeout(() => res(null), 15_000)),
          ]);
          // eslint-disable-next-line no-console
          console.log('[nextjs-b9] wasm trace at exit:', JSON.stringify(t));
        } catch (e) {
          // eslint-disable-next-line no-console
          console.log('[nextjs-b9] wasm trace unavailable:', String(e).slice(0, 160));
        }
      }
      // Pull the in-page flow trail with ONE raced evaluate — works
      // unless the main thread is fully pegged (in which case the race
      // losing IS the datapoint).
      if (DEEP_MODE && pageRef) {
        try {
          const trail = await Promise.race([
            pageRef!.evaluate(() => (globalThis as { __wc_flow?: string[] }).__wc_flow ?? []),
            new Promise<string[]>((res) => setTimeout(() => res(['<evaluate-raced-out: main thread pegged>']), 10_000)),
          ]);
          deepBreadcrumbs.push(...trail.map((t) => `trail ${t}`));
        } catch (e) { deepBreadcrumbs.push(`trail-error ${String(e).slice(0, 120)}`); }
      }
      // Flush deep breadcrumbs even on timeout — a stalled run's flow
      // trail is exactly the evidence we need (a success-path-only
      // flush lost two expensive runs' timelines).
      if (DEEP_MODE && deepBreadcrumbs.length) {
        try {
          const fsm = await import('node:fs');
          fsm.writeFileSync(DEEP_FLOW_LOG, deepBreadcrumbs.join('\n') + '\n');
        } catch { /* ignore */ }
      }
      await browser.close();
    }
  }, 960_000);
});
