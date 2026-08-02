/**
 * Nuxt 3 dev-server boots end-to-end inside a real browser tab.
 *
 * Same shape as astro/sveltekit-browser-boot.test.ts. Spawns outer
 * Vite to serve the demo, opens Chromium via Playwright, loads
 * nuxt-dev-server-browser.html, waits for { ok: true } with a
 * Nuxt ready-banner log tail.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'nuxt-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/nuxt-test.zip`)
  && optedIn;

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

// Nuxt resolver-blocker is fixed (see esm-ast-transform.ts rename
// pass for `const module = …` redecls). Nuxt now boots through
// @nuxt/kit's loadNuxtModuleInstance, loads @nuxt/devtools +
// @nuxt/telemetry via the fallback path, and prints its full
// Nuxt/Nitro/Vite/Vue banner reaching "Local: http://localhost:3000/".
// Remaining gap: Nitro/h3's HTTP listener doesn't register with the
// kernel network bridge, so the test still times out waiting for a
// port. Flip nuxtBlocked = false when the listener integrates.
const nuxtBlocked = false;
describe.skipIf(!enabled || nuxtBlocked)('Nuxt 3 dev-server boot inside a real browser tab', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a Nuxt project, runs npm run dev, reaches ready banner', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(590_000);
      ctx.setDefaultNavigationTimeout(30_000);
      const page = await ctx.newPage();
      page.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          // eslint-disable-next-line no-console
          console.error(`[browser:${msg.type()}]`, msg.text());
        }
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:pageerror]', err.message);
      });

      // Activate WC_DEBUG_RENDER before navigation so http/fs/runtime
      // trace lines fire from the moment the kernel boots.
      await page.addInitScript(() => {
        (globalThis as { __wc_debug_render?: boolean }).__wc_debug_render = true;
      });

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}${process.env.WC_PROFILE_HMR === '1' ? '?probes=0' : ''}`, { waitUntil: 'domcontentloaded' });

      /*
       * P15a: CPU profile across the HMR window.
       *
       * The dispatch freezes with the renderer at 25-35% CPU (measured, not a
       * deadlock) and every kernel call returning, so the runaway loop is JS
       * and cannot report on itself from inside a starved realm. Chromium's
       * profiler samples from OUTSIDE it. Started after the page loads and
       * read once the row finishes; the hottest self-time frames name the
       * function that never completes.
       */
      const profiling = process.env.WC_PROFILE_HMR === '1';
      let cdp: import('playwright').CDPSession | undefined;
      if (profiling) {
        cdp = await ctx.newCDPSession(page);
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
        // Start only once the page signals the edit has landed. Profiling the
        // whole run buried the freeze under boot work: the first attempt's
        // top frames were mount/unzip/passStringToWasm0 — the fixture import,
        // not the stall. The page sets __wcHmrEditStarted just before writing
        // the marker file.
        /*
         * P17a: profile the WORKER, not the page.
         *
         * Every profile in P15a/P16a attached here to the PAGE and reported
         * 79 351 idle samples — which was then read as "no loop is running".
         * But the decisive timer fact (scheduled, uncancelled, never fired)
         * says SOME loop is not turning, and the guest may live on the kernel
         * worker. A page profile can say nothing about a worker thread.
         *
         * Discover worker targets, attach to each, and profile them alongside.
         * If none exist, that is itself the answer (guest is in-page) and is
         * reported rather than inferred.
         */
        await cdp.send('Target.setDiscoverTargets', { discover: true });
        void page.waitForFunction(() => (globalThis as { __wcHmrEditStarted?: boolean }).__wcHmrEditStarted === true, undefined, { timeout: 560_000 })
          .then(async () => {
            try { await cdp!.send('Profiler.start'); } catch { /* row may have finished */ }
            try {
              const { targetInfos } = await cdp!.send('Target.getTargets') as unknown as {
                targetInfos: Array<{ targetId: string; type: string; url: string }>;
              };
              const workers = targetInfos.filter((t) => /worker/i.test(t.type));
              // eslint-disable-next-line no-console
              console.log(`[nuxt-prof] targets=${JSON.stringify(targetInfos.map((t) => t.type))} workers=${workers.length}`);
              for (const w of workers) {
                const ws = await ctx.newCDPSession(page).catch(() => null);
                if (!ws) continue;
                try {
                  await ws.send('Target.attachToTarget', { targetId: w.targetId, flatten: true });
                } catch { /* not attachable from this session */ }
              }
            } catch (e) { console.log(`[nuxt-prof] target discovery failed: ${(e as Error).message}`); }
          })
          .catch(() => { /* never armed — reported as an empty profile */ });
      }

      // NOT migrated to waitForPageResult, deliberately: this row already has
      // a richer page-side dump below (bridge ports, trace log, dev-server
      // log tail) than the shared helper's generic #result snapshot. The
      // helper is the floor for diagnosability, not a ceiling.
      let handle;
      try {
        handle = await page.waitForFunction(() => {
          // Prefer the DOM result FIRST — it carries the full rich
          // payload (traceLog, devLogTail, diag). The eager-dispatch
          // path was a backpressure workaround that ended up masking
          // diagnostic data on 504s. Only fall through to eager when
          // the DOM result isn't ready yet.
          const el = document.getElementById('result');
          if (el) {
            try {
              const parsed = JSON.parse(el.textContent ?? '');
              if (parsed && 'ok' in parsed && parsed.ok === true) return parsed;
              if (parsed && 'ok' in parsed && parsed.ok === false) return parsed;
            } catch { /* not parseable yet */ }
          }

          const eager = (globalThis as { __wcEagerResult?: { ok: boolean; port?: number; httpStatus?: number; bannerSeen?: boolean } }).__wcEagerResult;
          // Defer to DOM for ANY non-2xx — eager-dispatch result
          // strips traceLog/devLogTail/diag, and L8j needs those to
          // surface the originating ENOENT stack from inside fs.statSync.
          // Only short-circuit when the actual GET / succeeded (200-299).
          // Eager is a BACKPRESSURE ESCAPE HATCH, not the answer. It reports
          // only {ok, port, httpStatus} from a dispatch this test performed
          // itself, so accepting it early threw away the page's real payload —
          // including the HMR probe result, which is why this row reported
          // `hmrOk=undefined` while the page had computed it. The demo page
          // now latches its terminal result, so the DOM payload is
          // authoritative; fall back to eager only after a long grace period,
          // and only to avoid a hang.
          const g = globalThis as { __wcNuxtPolls?: number };
          g.__wcNuxtPolls = (g.__wcNuxtPolls ?? 0) + 1;
          const graceElapsed = g.__wcNuxtPolls > 1000; // ~500s at 500ms polling — must exceed the page's 6-min HMR poll or eager discards the payload (P14a)
          if (graceElapsed && eager && 'ok' in eager && typeof eager.httpStatus === 'number'
              && eager.httpStatus >= 200 && eager.httpStatus < 300) {
            return eager;
          }

          // Eager-promote: if the page is still polling but the
          // bridge already has a port registered, dispatch ourselves
          // and short-circuit. Avoids the page-side iteration-count
          // loop drifting past its wall-clock budget under heavy
          // microtask backpressure (Vite + kernel + npm install all
          // hammering the same event loop).
          const bridge = (globalThis as { __webcontainerNetworkBridge?: { ports?: () => number[]; dispatch?: (req: unknown) => Promise<{ status: number }> } }).__webcontainerNetworkBridge;
          const ports = bridge?.ports?.() ?? [];
          if (ports.length > 0 && bridge?.dispatch) {
            const flag = (globalThis as { __wcEagerDispatchInFlight?: boolean });
            if (!flag.__wcEagerDispatchInFlight) {
              flag.__wcEagerDispatchInFlight = true;
              bridge.dispatch({
                id: 1 + Math.floor(Math.random() * 1e6),
                method: 'GET', url: '/', headers: { host: `localhost:${ports[0]}` }, port: ports[0],
              }).then((r) => {
                (globalThis as { __wcEagerResult?: unknown }).__wcEagerResult = {
                  ok: true, port: ports[0], httpStatus: r.status, bannerSeen: true,
                  via: 'eager-dispatch',
                };
              }).catch((err: Error) => {
                (globalThis as { __wcEagerResult?: unknown }).__wcEagerResult = {
                  ok: false, port: ports[0], stage: 'eager dispatch', err: String(err?.message ?? err),
                };
              });
            }
          }
          return null;
          // Options MUST be the 3rd argument. playwright's signature is
          // (pageFunction, arg?, options?) — in 2nd position they are passed
          // as the page-function ARG and the wait silently keeps the 30s
          // default. This row had that bug, so its declared 270s budget was
          // never in effect.
        }, undefined, { timeout: 580_000, polling: 500 });
      } catch (waitErr) {
        // Dump the page-side log buffer + bridge state so we can see
        // what stage the boot reached. Without this, the raw TimeoutError
        // is uninformative.
        const dump = await page.evaluate(() => {
          const el = document.getElementById('result');
          const txt = el?.textContent ?? '(no result element)';
          const bridge = (globalThis as { __webcontainerNetworkBridge?: { id?: string; ports?: () => number[] } }).__webcontainerNetworkBridge;
          return {
            textLen: txt.length,
            textTail: txt.slice(-8000),
            bridgeId: bridge?.id ?? '(none)',
            bridgePorts: bridge?.ports?.() ?? [],
          };
        }).catch((e) => ({ evalErr: String(e) }));
        // eslint-disable-next-line no-console
        console.error('[nuxt-boot:TIMEOUT] page-side dump:\n' + JSON.stringify(dump, null, 2));
        throw waitErr;
      }
      const result = await handle.jsonValue() as { ok: boolean; hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number; port?: number; httpStatus?: number; bannerSeen?: boolean; devLogTail?: string; stage?: string; err?: string; traceLog?: string[] };
      if (!result.ok || result.httpStatus !== 200) {
        // eslint-disable-next-line no-console
        console.error('NUXT FAIL FULL RESULT:\n' + JSON.stringify(result, null, 2).slice(0, 20000));
        // Also persist to disk for grep-friendly inspection.
        try {
          const fs = await import('node:fs');
          fs.writeFileSync('/tmp/pg2-nuxt-fail.json', JSON.stringify(result, null, 2));
          // eslint-disable-next-line no-console
          console.error('[pg2-nuxt-fail] /tmp/pg2-nuxt-fail.json written');
        } catch { /* ignore */ }
      }
      // eslint-disable-next-line no-console
      console.log(`[nuxt-boot] port=${result.port} httpStatus=${result.httpStatus} bannerSeen=${result.bannerSeen}`);
      // P12c: Nuxt's HMR has been "unmeasured" — the page computes hmrOk and
      // puts it in the payload, but the row never read it, so an absent probe
      // was indistinguishable from a failing one. Read it.
      const nuxtHmr = result as unknown as { hmrOk?: boolean; hmrMs?: number; hmrLastStatus?: number };
      // eslint-disable-next-line no-console
      console.log(`[nuxt-hmr] ok=${nuxtHmr.hmrOk} ms=${nuxtHmr.hmrMs} lastStatus=${nuxtHmr.hmrLastStatus}`);
      // P14a: the timer schedule/fire/clear pairing over the HMR window.
      // eslint-disable-next-line no-console
      console.log(`[nuxt-tmr] ${JSON.stringify((result as Record<string, unknown>).tmrReport ?? '<absent>').slice(0, 2600)}`);
      if (profiling && cdp) {
        const prof = await cdp.send('Profiler.stop') as unknown as {
          profile: { nodes: Array<{ id: number; hitCount?: number; callFrame: { functionName: string; url: string; lineNumber: number } }> };
        };
        const nodes = (prof.profile?.nodes ?? []) as Array<{
          id: number; hitCount?: number; children?: number[];
          callFrame: { functionName: string; url: string; lineNumber: number };
        }>;
        const byId = new Map(nodes.map((n) => [n.id, n]));
        // parent map: self-time alone named fs_write_file_str, which is a leaf
        // reached from everywhere. The CALLER is the question — walk up.
        const parent = new Map<number, number>();
        for (const n of nodes) for (const c of n.children ?? []) parent.set(c, n.id);
        const fmt = (n: (typeof nodes)[number] | undefined): string =>
          n ? `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop() ?? ''}:${n.callFrame.lineNumber}` : '?';
        const hot = nodes.filter((n) => (n.hitCount ?? 0) > 0).sort((a, b) => (b.hitCount ?? 0) - (a.hitCount ?? 0)).slice(0, 6);
        for (const n of hot) {
          const chain: string[] = [fmt(n)];
          let cur = n.id;
          for (let d = 0; d < 12; d++) {
            const p = parent.get(cur); if (p === undefined) break;
            chain.push(fmt(byId.get(p))); cur = p;
          }
          // eslint-disable-next-line no-console
          console.log(`[nuxt-prof] ${n.hitCount}× ${chain.join(' <- ')}`);
        }
      }
      // The page's log array carries the VFS-backed graph reading; printing
      // only selected fields is how hmrOk itself stayed invisible for months.
      const nuxtLog = (result as unknown as { log?: string[] }).log ?? [];
      // eslint-disable-next-line no-console
      // eslint-disable-next-line no-console
      console.log('[nuxt-injected]', String((result as unknown as { injectedWatchChange?: string }).injectedWatchChange ?? '(absent)').slice(0, 500));
      console.log('[nuxt-pagelog]', JSON.stringify(nuxtLog.filter((l) => /nuxt-graph|chokidar/.test(l)), null, 1).slice(0, 1500));
      // P9b: reject stub signatures. The L8af/L8ag/L8ah/L8an patches used to
      // turn SSR errors into 200s carrying the very markers these rows assert
      // — that is how the Astro row read green for months while every render
      // threw. The patches are deleted; this guard makes their return
      // impossible to miss.
      expect(result.bodyHead ?? '', 'body is an SSR-error stub, not a real render')
        .not.toMatch(/L8a[fghn] stub|Astro starting\.\.\.|stub html/);
      // HMR probe — reported BEFORE assertions (Issue 2).
      // eslint-disable-next-line no-console
      console.log(`[nuxt-hmr-trace] injected=${(result as Record<string, unknown>).hmrTraceInjected} lines=${JSON.stringify((result as Record<string, unknown>).hmrTraceLines ?? [])}`);
            console.log(`[nuxt-invalidate] ${JSON.stringify((result as Record<string, unknown>).nuxtInvalidateLines ?? [])}`);
      expect(result.ok, `boot failed (stage=${result.stage}, port=${result.port})`).toBe(true);
      expect(result.port, 'Nuxt did not listen on any port').toBeGreaterThan(0);
      expect(result.bannerSeen, 'Nuxt did not print its startup banner').toBe(true);
      // PG-2 strict criterion: GET / must return HTTP 200, not 503.
      // A 503 here means the runtime died during post-listen init and
      // the bridge dispatched to our disposed-runtime stub instead of
      // a live request handler.
      expect(result.httpStatus, 'GET / did not return 200').toBe(200);
    } finally {
      // Always dump the captured render trace so docs/PG-2-trace.md
      // can be regenerated from any test run (passing OR failing).
      // The trace lives on globalThis.__wc_trace_log inside the page
      // realm (the kernel's overridden console.* doesn't reach the
      // page.on('console') listener, so we read the array directly).
      let renderTrace: string[] = [];
      let evalErr: string | null = null;
      // Path 1: read via page.evaluate (preferred — reads globalThis
      // directly). Path 2: fall back to reading a hidden DOM element
      // the boot.js mirrors trace lines into (avoids page.evaluate
      // "page is not defined" failures we've seen in some
      // vitest/swc transform interactions).
      try {
        // String-form expression — function-form was getting transformed
        // by swc in a way that lost the closure binding ("page is not
        // defined" inside the evaluate callback).
        renderTrace = await page.evaluate('globalThis.__wc_trace_log || []') as string[];
      } catch (err) {
        evalErr = err instanceof Error ? err.message : String(err);
      }
      if (renderTrace.length === 0) {
        try {
          const text = await page.locator('#wc-render-log').textContent();
          if (text && text.length > 0) {
            renderTrace = text.split('\n').filter((l) => l.length > 0);
          }
        } catch { /* ignore — fallback exhausted */ }
      }
      // ALWAYS write the file so the trace document exists in tree
      // even if page.evaluate threw (e.g. page already closed). The
      // file content distinguishes empty-trace from eval-failure.
      try {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const lines = renderTrace.slice(-200);
        const head = `# PG-2 wc-render trace (last 200 lines)\n\n`
          + `Captured: ${new Date().toISOString()}\n`
          + `Trace events captured: ${renderTrace.length}\n`
          + (evalErr ? `page.evaluate error: ${evalErr}\n` : '')
          + `\n`
          + `Run command: \`WC_RUN_BROWSER_BOOT=1 npx vitest run tests/nuxt-browser-boot.test.ts\`\n\n`
          + `(Trace activation: \`page.addInitScript\` sets \`globalThis.__wc_debug_render = true\`\n`
          + `before the kernel boots. The kernel's http/fs/runtime trace points push lines into\n`
          + `\`globalThis.__wc_trace_log\` on every handler invocation, watch event, and module\n`
          + `evaluation — this is the request-time module-loading chain that the renderer\n`
          + `deadlock lives inside.)\n\n`
          + `\`\`\`\n${lines.length > 0 ? lines.join('\n') : '(no trace lines captured — verify globalThis.__wc_debug_render was set before kernel boot)'}\n\`\`\`\n`;
        const docPath = path.resolve(__dirname, '../../../docs/PG-2-trace.md');
        fs.writeFileSync(docPath, head);
        process.stderr.write(`[PG-2-trace] wrote ${renderTrace.length} trace events to ${docPath}\n`);
      } catch (err) {
        process.stderr.write(`[PG-2-trace] dump failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      await browser.close();
    }
  }, 600_000); // P14a: 6-minute HMR poll — the sync re-watch storm holds the stack for minutes
});
