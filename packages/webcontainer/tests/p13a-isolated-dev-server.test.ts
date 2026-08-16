/**
 * P13a — can a dev server run under the DEFAULT (opaque-origin) boot?
 *
 * Every framework ✓ in PARITY is qualified by "same-realm", because
 * docs/repros/P1c-vite-opaque-isolation.md records a stall here whose cause was
 * given only as "some part of its bootstrap depends on facilities the opaque
 * origin does not provide". This row calls `WebContainer.boot()` with NO
 * isolation option and reports, every 10s, the tail of vite's output — so a
 * stall names where it stopped rather than going silent, which is exactly what
 * left the original cause unnamed.
 */
/**
 * Vite dev server boots end-to-end inside a real browser tab.
 *
 * This is the "production app boot" proof that completes the chain:
 *   1. Real Chromium tab (Playwright headless)
 *   2. Page imports the @dyspel/webcontainer package
 *   3. WebContainer.boot() in the browser realm
 *   4. Fetch + mount a real Vite-react project (test-dispel-master)
 *   5. Run `npm install` inside the kernel
 *   6. Run `npm run dev` → Vite's worker manager → ESM transform →
 *      HTTP server on the in-container NetworkBridge
 *   7. Verify Vite reports its "ready in Nms" banner
 *
 * What this DOES prove:
 *   - The kernel + worker manager + spawn + npm + node-runtime +
 *     module preprocess + ESM AST transform + http server + …
 *     all work together under a real browser, end-to-end.
 *
 * What this does NOT prove:
 *   - Fetching Vite's served HTML through the Service Worker
 *     intercept path (requires sw/ registration which the bare
 *     demo page doesn't do — same SW infrastructure as
 *     demo/main.js but added to a new harness).
 *   - HMR roundtrip (a fs.watch in the kernel → ws frame to the
 *     page) — separate test surface.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1. Cold start including npm
 * install is ~30–60 s.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'vite-isolated-dev-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
// Real gate is "do we have the moving parts to run a browser test."
// The earlier WC_RUN_BROWSER_BOOT=1 opt-in only existed so an
// unsuspecting `npx vitest run` wouldn't spawn Playwright; now the
// framework-boot harness specifically targets these tests by name,
// so we let them run whenever the prerequisites are on disk.
// Opt-in via WC_RUN_BROWSER_BOOT=1, matching every other browser row.
// Measured 2026-07-31: without it these three P13a rows ran in the plain suite
// alongside 226 other files under vitest's default file parallelism, each
// launching a Chromium, a vite server and a WASM kernel — the same starvation
// that produced the gate flake (docs/repros/P7a-gate-flake.md). One suite run
// in seven failed here on a 180s waitForFunction timeout, the identical
// signature. The gate sets this env, so the gated rows still run there.
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/test-dispel-master.zip`);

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

describe.skipIf(!enabled)('P13a — vite dev server under the DEFAULT isolated boot', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts a Vite project, runs npm install + npm run dev, reaches ready banner', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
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

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      // Poll #result for a final ok/false payload. Vite cold-start
      // inside the kernel is the long pole (~30s idle on this host, but
      // several times that under load — this timed out at 90 s during a
      // full-suite run on 2026-07-26, reporting a healthy Vite as broken).
      // Budget for the loaded case, since that is how CI runs it.
      const result = await waitForPageResult<{
        ok: boolean;
        viteLogTail?: string;
        stage?: string;
        err?: string;
        port?: number;
        httpStatus?: number;
        bodyLen?: number;
        containsHtml?: boolean;
        bodyHead?: string;
      }>(page, { timeoutMs: 180_000, pollMs: 500, label: 'vite-browser-boot' });
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 800)}`).toBe(true);
      expect(result.viteLogTail ?? '').toMatch(/VITE\s+v\d|ready in/);
      // eslint-disable-next-line no-console
      console.log(`[vite-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
      // P27c: the WS-upgrade divergence, measured rather than asserted.
      // Report-only — this row's subject is HTTP serving under isolation.
      // eslint-disable-next-line no-console
      console.log(`[p27c-ws] outcome=${(result as Record<string, unknown>).wsOutcome} code=${(result as Record<string, unknown>).wsCode}`);
      // P9b: reject stub signatures. The L8af/L8ag/L8ah/L8an patches used to
      // turn SSR errors into 200s carrying the very markers these rows assert
      // — that is how the Astro row read green for months while every render
      // threw. The patches are deleted; this guard makes their return
      // impossible to miss.
      expect(result.bodyHead ?? '', 'body is an SSR-error stub, not a real render')
        .not.toMatch(/L8a[fghn] stub|Astro starting\.\.\.|stub html/);
      expect(result.httpStatus, `GET / did not return 200 (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(200);
      expect(result.containsHtml, `response missing <html (bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
      // Framework-specific marker: Vite dev injects its HMR client at
      // `/@vite/client` and wraps user entry modules with `type="module"`
      // script tags. Either substring proves the served HTML was
      // actually produced by Vite, not a generic 200 from an unrelated
      // handler.
      // Full-body flags from the page (2026-08-01): the served HTML now leads
      // with OUR injected Buffer polyfill, so bodyHead's first 600 chars no
      // longer contain the vite bits — a substring-of-head check false-fails
      // on genuinely container-served content. The page computes markerFound
      // over the WHOLE body and shellDetected against the outer demo shell
      // (the vacuous-green fallback this row previously accepted).
      const flags = result as Record<string, unknown>;
      expect(flags.shellDetected, 'served the OUTER demo shell — previewUrl was not intercepted (the vacuous green)').toBe(false);
      expect(flags.markerFound, `container marker missing in full body (bodyHead=${(result.bodyHead ?? '').slice(0, 300)})`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
