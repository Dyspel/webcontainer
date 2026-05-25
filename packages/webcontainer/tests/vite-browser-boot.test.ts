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

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'vite-dev-server-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
// Real gate is "do we have the moving parts to run a browser test."
// The earlier WC_RUN_BROWSER_BOOT=1 opt-in only existed so an
// unsuspecting `npx vitest run` wouldn't spawn Playwright; now the
// framework-boot harness specifically targets these tests by name,
// so we let them run whenever the prerequisites are on disk.
const enabled = playwrightAvailable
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

describe.skipIf(!enabled)('vite dev-server boot inside a real browser tab', () => {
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
      // inside the kernel is the long pole (~30s on this host);
      // give it a 90 s budget.
      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const parsed = JSON.parse(el.textContent ?? '');
          if (parsed && 'ok' in parsed && parsed.ok === true) return parsed;
          if (parsed && 'ok' in parsed && parsed.ok === false) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 90_000, polling: 500 });
      const result = await handle.jsonValue() as {
        ok: boolean;
        viteLogTail?: string;
        stage?: string;
        err?: string;
        port?: number;
        httpStatus?: number;
        bodyLen?: number;
        containsHtml?: boolean;
        bodyHead?: string;
      };
      expect(result.ok, `boot failed: ${JSON.stringify(result).slice(0, 800)}`).toBe(true);
      expect(result.viteLogTail ?? '').toMatch(/VITE\s+v\d|ready in/);
      // eslint-disable-next-line no-console
      console.log(`[vite-200] port=${result.port} httpStatus=${result.httpStatus} bodyLen=${result.bodyLen} containsHtml=${result.containsHtml}`);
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
