/**
 * vite 8 from a fresh install: `npm install` runs inside the container, then
 * `vite build`.
 *
 * The other vite 8 rows mount fixtures with node_modules baked in, pinned to
 * the releases of the day they were made. This one ships only package.json
 * (`"vite": "^8.0.0"`, nothing else), index.html and src/, so it installs
 * whatever the registry serves today. That is deliberate: it is how a user
 * starts, and the only row that sees upstream change shape. On 2026-12-17 it
 * found three gaps the pinned rows could not:
 *   - npm never installed `@rolldown/binding-wasm32-wasi` (an optional
 *     dependency), the one rolldown binding a browser can load;
 *   - rolldown 1.5's binding depends on nothing but `node:wasi`, which needed
 *     a WASI implementation from the project;
 *   - its loader's shape (bundled runtime, trailing semicolon) slipped past
 *     the P33b async-instantiate patch.
 * Differential: the same package.json built on real Node (vite 8.4.4,
 * rolldown 1.5.1, NAPI_RS_FORCE_WASI=true, `npm install --force` because real
 * npm refuses a wasm32 binding on x64) exits 0 with dist/index.html.
 *
 * Needs the registry, through the page's npm relay. Opt-in like every
 * browser row.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'generic-build-browser.html';
const FIXTURE = 'vite8-fresh-test.zip';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/${FIXTURE}`);

interface ViteCtx { proc: ChildProcess; port: number }

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], { cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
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

interface BuildResult {
  installExit?: number;
  versions?: Record<string, string>;
  buildExit?: number;
  artifacts?: Record<string, string[] | string>;
  buildLogTail?: string;
  buildErrLines?: string[];
}

describe.skipIf(!enabled)('vite 8 from a fresh in-container npm install', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) vite.proc.kill('SIGTERM'); });

  it('npm install then vite build emits dist/index.html and an assets dir', async (ctx) => {
    if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(600_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[vite8-fresh:pageerror]', e.message));
      const url = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`
        + `?fixture=${FIXTURE}&exec=node&args=node_modules/.bin/vite,build&out=dist`
        // rolldown's pool threads block on Atomics.wait: real threads only.
        + '&env=WC_REAL_FILE_WORKERS=1';
      await page.goto(url, { waitUntil: 'domcontentloaded' });

      const r = await waitForPageResult<BuildResult>(page, {
        timeoutMs: 540_000, pollMs: 1000, label: 'vite8-fresh',
      });
      const binding = await page.evaluate(() => {
        const t = (globalThis as { __wc_wasmTrace?: { attempted?: Array<{ spec: string; root: string; found: number }> } })
          .__wc_wasmTrace;
        return (t?.attempted ?? []).filter((a) => a.spec.startsWith('<wasi-preload'));
      });
      // eslint-disable-next-line no-console
      console.log('[vite8-fresh]', JSON.stringify({
        installExit: r.installExit, versions: r.versions, buildExit: r.buildExit,
        artifacts: r.artifacts, binding,
      }).slice(0, 1500));
      // eslint-disable-next-line no-console
      console.log('[vite8-fresh] errLines', JSON.stringify(r.buildErrLines ?? []).slice(0, 6000));

      expect(r.installExit, 'npm install failed').toBe(0);
      expect(binding.some((b) => b.spec === '<wasi-preload>' && b.found > 10),
        `rolldown's WASI binding did not load: ${JSON.stringify(binding)}`).toBe(true);
      expect(r.buildExit, `build did not exit 0 — log=${(r.buildLogTail ?? '').slice(-600)}`).toBe(0);
      const dist = r.artifacts?.dist;
      expect(Array.isArray(dist), `dist absent: ${JSON.stringify(dist)}`).toBe(true);
      expect(dist as string[]).toContain('index.html');
      expect(dist as string[]).toContain('assets');
    } finally {
      await browser.close();
    }
  }, 600_000);
});
