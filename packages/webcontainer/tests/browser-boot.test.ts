/**
 * Real-browser-tab boot end-to-end test.
 *
 * Closes the "actual production app boots in a real browser tab"
 * gap from PARITY-EVIDENCE.md by driving headless Chromium against
 * demo/reference/browser-boot-test.html. The page boots a WebContainer, runs
 * `node -e ...`, and writes the result into a DOM element; this
 * test reads that element and asserts the contract.
 *
 * What this proves end-to-end:
 *   1. The kernel WASM compiles and runs in a browser realm
 *   2. WebContainer.boot() returns a usable container
 *   3. container.spawn() returns a process whose .output and .exit
 *      pipe correctly into the page
 *   4. node -e via the WorkerManager pipeline executes inside the
 *      service worker / worker context Chromium provides
 *
 * Opt-in: needs Playwright + Vite + a workspace install. Set
 * WC_RUN_BROWSER_BOOT=1 to enable in CI runs; default off because
 * the cold start (Vite + Chromium launch) is ~5-10 s.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'browser-boot-test.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && optedIn;

interface ViteCtx {
  proc: ChildProcess;
  port: number;
}

async function bootVite(): Promise<ViteCtx> {
  // Vite dev server, in DEMO_DIR. We tell vite to pick a random
  // free port via --port=0 and parse the banner for the actual
  // port (5173+ depending on availability).
  const proc = spawn('npx', ['vite', '--port', '0'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (chunk: Buffer) => {
      const m = chunk.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/);
      if (m) {
        clearTimeout(timer);
        res(Number(m[1]));
      }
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

describe.skipIf(!enabled)('real-browser-tab boot (R7-future / production proof)', () => {
  let vite: ViteCtx;
  beforeAll(async () => {
    vite = await bootVite();
  }, 60_000);
  afterAll(async () => {
    if (vite) await tearDownVite(vite);
  });

  it('Chromium boots WebContainer + runs node -e + reports captured stdout', async () => {
    // Dynamic import so the test file loads under Node even when
    // Playwright isn't installed (skipIf above handles the skip,
    // but the import would still execute at parse time).
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const url = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`;
      // Surface console + errors to the test log so a failure
      // tells you what blew up inside the browser tab, not just
      // "result element didn't change".
      page.on('console', (msg) => {
        // eslint-disable-next-line no-console
        console.error(`[browser:${msg.type()}]`, msg.text());
      });
      page.on('pageerror', (err) => {
        // eslint-disable-next-line no-console
        console.error('[browser:error]', err.message);
      });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      // Poll the #result element until it contains JSON we can
      // parse. WebContainer.boot() + node -e is well under 10 s
      // on a cold start.
      const json = await page.waitForFunction(
        () => {
          const el = document.getElementById('result');
          const t = el && el.textContent;
          if (!t || t === 'PENDING') return null;
          return t;
        },
        { timeout: 30_000 },
      );
      const text = await json.jsonValue() as string;
      const parsed = JSON.parse(text);
      expect(parsed.ok, `browser reported failure: ${text}`).toBe(true);
      // 1. Baseline node -e through worker manager.
      expect(parsed.baseline.captured).toContain('hello-from-browser 3');
      expect(parsed.baseline.exit).toBe(0);
      // 2. WebContainer.fs.{mkdir,writeFile,readFile} round-trip
      //    through the kernel under a browser realm.
      expect(parsed.fs.read).toBe('persisted in browser');
      // 3. spawned node script reads back via require('fs') and
      //    pipes JSON through process.stdout — covers the runtime
      //    side of fs + Buffer + JSON inside the browser-hosted
      //    kernel.
      const scriptParsed = JSON.parse(parsed.scriptOut);
      expect(scriptParsed.read).toBe('persisted in browser');
      expect(scriptParsed.upper).toBe('PERSISTED IN BROWSER');
      expect(parsed.scriptExit).toBe(0);
      // 4. fs.watch fired on a write — the primitive HMR depends on.
      //    Vite/chokidar's whole watcher pipeline rides on top of this
      //    fs.watch surface, so this is the load-bearing assertion for
      //    "production app HMR could work" in a browser realm.
      expect(parsed.watchExit).toBe(0);
      const watchParsed = JSON.parse(parsed.watchOut);
      expect(watchParsed.eventCount, `fs.watch fired 0 times; events: ${parsed.watchOut}`).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
