/**
 * P18b — the built output is actually SERVABLE.
 *
 * Only Next's build output was ever proven servable (`next start`, P11b). The
 * other rows prove artifacts exist on disk, and this repo has been misled by
 * that three times: `next build` exited 0 with unservable output, `npm install`
 * exited 0 having installed nothing, and three framework builds exited 0 having
 * produced nothing.
 *
 * Each case builds, starts a server over the emitted output, and requires
 * framework-distinct content back through the preview URL — with the outer demo
 * shell rejected, since that fallback answers 200 + HTML for any path and has
 * already produced one round of vacuous greens (P14c).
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
const TEST_PAGE = 'build-serve-generic-browser.html';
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

interface ServeResult {
  ok: boolean; fw?: string; buildExit?: number; port?: number; httpStatus?: number;
  bodyLen?: number; shellDetected?: boolean; markerFound?: boolean; bodyHead?: string;
  srvLogTail?: string; buildTail?: string; stage?: string; err?: string;
}

const FRAMEWORKS = ['astro', 'nuxt', 'remix', 'qwik', 'vite', 'sveltekit'] as const;

describe.skipIf(!enabled)('P18b — built output is servable', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  // Tracked RED via it.fails with a repro
  // (docs/repros/P18b-build-output-served.md), so the gate reddens if either
  // silently starts passing without the docs being updated:
  //   nuxt  — serves, then 500s (cause not yet measured)
  //   remix — build is non-deterministic; when it does produce output the
  //           preview fetch throws a self-nested FetchError
  // qwik was red because its fixture had no build script and no adapter wired,
  // so `vite build` emitted no index.html. P20a supplied the standard SSG
  // config the fixture was missing and it now serves 200 with real content —
  // a fixture gap, confirmed by fixing it.
  // ALL FOUR GREEN as of P26 (2026-08-16). remix: react-dom/server was
  // resolving to the browser build, which lacks renderToPipeableStream
  // (P26a). nuxt: the esbuild passthrough silently dropped vite's define
  // substitutions, so __NUXT_ASYNC_CONTEXT__ reached runtime bare (P26b).
  // EMPTY as of P31a (2026-08-19). sveltekit went green for the first time
  // ever, four walls deep: async-module propagation (loader wait-graph +
  // instrumented top-level awaits), the worker env-window fix (B15 one
  // variable over -- a deferred body read SVELTEKIT_FORK after the hook
  // restored env), and listen() coercing string ports in its options form
  // (adapter-node forwards process.env.PORT). 200 / 7440B / marker found.
  const TRACKED_RED = new Set([]);
  for (const fw of FRAMEWORKS) {
    const runner = TRACKED_RED.has(fw) ? it.fails : it;
    runner(`${fw}: build output serves real content`, async (ctx) => {
      if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, args: [] });
      try {
        const bctx = await browser.newContext();
        bctx.setDefaultTimeout(700_000);
        const page = await bctx.newPage();
        page.on('pageerror', (e) => console.error(`[${fw}:pageerror]`, e.message));
        await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?fw=${fw}`, { waitUntil: 'domcontentloaded' });

        const r = await waitForPageResult<ServeResult>(page, { timeoutMs: 680_000, pollMs: 1000, label: `p18b-${fw}` });
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}]`, JSON.stringify({
          ok: r.ok, stage: r.stage, buildExit: r.buildExit, httpStatus: r.httpStatus,
          bodyLen: r.bodyLen, shellDetected: r.shellDetected, markerFound: r.markerFound,
          // P20a: the bound port and the URL actually fetched. httpStatus 0
          // means the fetch THREW — without these two, "threw" cannot be told
          // from "wrong port" or "wrong origin".
          port: r.port, previewUrl: (r as unknown as { previewUrl?: string }).previewUrl,
          outAppearedMs: (r as unknown as { outAppearedMs?: number }).outAppearedMs,
          probes: (r as unknown as { probes?: Record<string, unknown> }).probes,
          fetchErr: (r as unknown as { fetchErr?: string }).fetchErr,
          fetchClobbered: (r as unknown as { fetchClobbered?: string }).fetchClobbered,
        }));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] pagelog`, JSON.stringify((r as unknown as { log?: string[] }).log ?? []).slice(-700));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] bodyErr`, JSON.stringify((r as unknown as { bodyErr?: string[] }).bodyErr ?? []).slice(0, 800));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] srvErr`, JSON.stringify((r as unknown as { srvErrLines?: string[] }).srvErrLines ?? []).slice(0, 900));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] srvHead`, JSON.stringify((r as unknown as { srvLogHead?: string }).srvLogHead ?? (r.buildTail ?? r.err ?? '')).slice(0, 700));
        // The END of buildTail, not its head. srvHead prints buildTail.slice(0,700)
        // — the first 700 chars of the last 1500 — which for a build that exits
        // 0 having emitted nothing shows the asset listing and hides whatever
        // the adapter said afterwards. That is where the reason lives.
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] buildEnd`, JSON.stringify((r.buildTail ?? '').slice(-700)));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] errLines`, JSON.stringify((r as unknown as { errLines?: string[] }).errLines ?? '<absent>'));
        // P30a: the frozen-build diagnostic's payload — the curated print
        // above drops unknown fields, which is how the first frozen run
        // carried its evidence all the way out and then lost it HERE.
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] frozen`, JSON.stringify({
          tally: (r as unknown as { tally?: unknown }).tally,
          stuckCount: (r as unknown as { stuckCount?: number }).stuckCount,
          releasedCount: (r as unknown as { releasedCount?: number }).releasedCount,
          unsettledDeps: (r as unknown as { unsettledDeps?: unknown }).unsettledDeps,
          stuckSample: (r as unknown as { stuckSample?: string[] }).stuckSample,
          esb: (r as unknown as { esb?: unknown }).esb,
          impTotals: (r as unknown as { impTotals?: unknown }).impTotals,
          pendingImports: (r as unknown as { pendingImports?: string[] }).pendingImports,
          pendingDetail: (r as unknown as { pendingDetail?: unknown }).pendingDetail,
          realTail: (r as unknown as { realTail?: string[] }).realTail,
        }).slice(0, 2600));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] listen`, JSON.stringify((r as unknown as { listenLines?: string[] }).listenLines ?? '<absent>').slice(0, 800));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] bridge`, JSON.stringify((r as unknown as { bridgeLines?: string[] }).bridgeLines ?? '<absent>').slice(0, 1400));
        // eslint-disable-next-line no-console
        console.log(`[p18b-${fw}] nitro`, JSON.stringify({
          probe: (r as unknown as { nitroProbe?: unknown }).nitroProbe,
          err: (r as unknown as { nitroErrLines?: string[] }).nitroErrLines,
          miss: (r as unknown as { resolveMissLines?: string[] }).resolveMissLines,
          remix: { probe: (r as unknown as { remixProbe?: unknown }).remixProbe, err: (r as unknown as { remixErrLines?: string[] }).remixErrLines },
        }).slice(0, 1200));

        // ok FIRST: when the page returns early (e.g. stage='server-ready'),
        // shellDetected is undefined and asserting it first reports "served the
        // outer shell" for a run that never served anything — hiding the real
        // stage behind a wrong message.
        expect(r.ok, `${fw} build output not servable at stage=${r.stage}: ${JSON.stringify(r).slice(0, 800)}`).toBe(true);
        expect(r.shellDetected, `${fw}: served the OUTER demo shell — nothing intercepted the preview URL`).toBe(false);
        expect(r.httpStatus, `${fw}: served output did not return 200`).toBe(200);
      } finally {
        await browser.close();
      }
    }, 740_000);
  }
});
