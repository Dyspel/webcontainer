/**
 * P33 — Vite 8 / rolldown boot row. Cloned from vite-browser-boot; the fixture
 * bakes node_modules including @rolldown/binding-wasm32-wasi (10.4MB wasm),
 * and the page spawns dev with NAPI_RS_FORCE_WASI="true" (exact string —
 * rolldown's loader gate). Differential on record: the SAME fixture, native on
 * binyu@server's real node — build exit 0 with a hashed bundle, dev 200.
 * Anything failing here is ours. NOT in the gate: measured RED.
 *
 * Six walls were named and five fixed (docs/repros/P33b-vite8-wasm-ceiling-
 * walls.md): our parser intercept swallowing the wasi binding, both >8MB wasm
 * ceilings, the pool worker's own instantiate, and the worker file hook
 * applying no package patches. The sixth is architectural and stops here —
 * `Atomics.wait cannot be called in this context`, thrown inside rolldown's
 * threaded wasm, because the guest runs on a browser main thread
 * (docs/repros/P33b-atomics-wait-main-thread.md).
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
const TEST_PAGE = 'vite8-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
// Opt-in, unlike the other boot rows, because this one is MEASURED RED and
// its cause is architectural rather than a pending fix: rolldown's wasm is a
// threaded build whose `Atomics.wait` is illegal on a browser main thread,
// and our guest is on one in both boot modes
// (docs/repros/P33b-atomics-wait-main-thread.md). Keeping it in the default
// suite would make every plain `vitest run` red for a known, documented
// limit. It stays a real row — run it with WC_RUN_BROWSER_BOOT=1 — so the
// day the guest moves off the main thread, this is what proves it.
const enabled = process.env.WC_RUN_BROWSER_BOOT === '1'
  && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/vite8-test.zip`);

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

describe.skipIf(!enabled)('P33 — vite 8 (rolldown) dev-server boot inside a real browser tab', () => {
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
      // eslint-disable-next-line no-console
      console.log('[vite8-err]', JSON.stringify((result as unknown as { errLines?: string[] }).errLines ?? '<absent>'));
      // eslint-disable-next-line no-console
      console.log('[vite8-binding]', JSON.stringify((result as unknown as { bindingProbe?: string }).bindingProbe ?? '<absent>'));
      // eslint-disable-next-line no-console
      console.log('[vite8-wasmtrace]', JSON.stringify((result as unknown as { wasmTrace?: unknown }).wasmTrace ?? '<absent>').slice(0, 2400));
      // The guest's OWN output, always — it is in the payload either way, and
      // reaching it only through a truncated assertion message is how a run
      // that already carried its explanation still cost another run (p13c
      // documents the same trap for build logs).
      // eslint-disable-next-line no-console
      console.log('[vite8-devlog]', JSON.stringify(
        (result as unknown as { viteLog?: string }).viteLog ?? result.viteLogTail ?? '<absent>',
      ).slice(0, 1600));
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 800)}`).toBe(true);
      expect(result.viteLogTail ?? '').toMatch(/VITE\s+v\d|ready in/);
      // eslint-disable-next-line no-console
      console.log(`[vite8-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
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
      const viteMarker = /\/@vite\/client|type="module"/.test(result.bodyHead ?? '');
      expect(viteMarker, `vite marker missing (no '/@vite/client' or 'type="module"' in bodyHead=${(result.bodyHead ?? '').slice(0, 400)})`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 240_000);
});
