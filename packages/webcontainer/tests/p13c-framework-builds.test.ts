/**
 * P13c — drive the four builds that have never been driven.
 *
 * PARITY lists Astro, Remix, Nuxt and Qwik builds as "✗ untested". They were
 * untested for a concrete reason found here: none of those fixtures HAS a
 * `build` script — only `dev` — so `npm run build` could only ever have
 * errored. Each framework's CLI is invoked directly instead, as the Next build
 * row already does.
 *
 * Asserts ARTIFACTS, not exit codes. Exit 0 has twice been misleading in this
 * repo: `next build` exited 0 while its output was unservable (P11b), and
 * `npm install` exited 0 having installed nothing (P13a). So a row passes only
 * when a real output directory exists AND is non-empty.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 — each case is a full install-free build.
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

interface BuildResult {
  ok: boolean; installExit?: number; buildExit?: number;
  artifacts?: Record<string, string[] | string>; producedDirs?: string[];
  buildLogTail?: string; buildErrLines?: string[]; provExit?: number; wasmNodePresent?: boolean; provLogTail?: string; err?: string;
}

const CASES = [
  // P13c: astro and remix are invoked through `node <bin>` rather than `npx
  // <bin>`. Both exited 0 having produced nothing under npx, with a build log
  // that stopped after module loading and no suppress line from any of the
  // three process.exit paths. `node <bin>` removes one whole layer (npx's own
  // resolve-and-exec) from the question, and is the more deterministic
  // invocation regardless of the outcome.
  { fw: 'astro', fixture: 'astro-test.zip', exec: 'node', args: 'node_modules/.bin/astro,build', out: 'dist' },
  { fw: 'remix', fixture: 'remix-test.zip', exec: 'node', args: 'node_modules/.bin/remix,vite:build', out: 'build,dist' },
  { fw: 'nuxt', fixture: 'nuxt-test.zip', exec: 'npx', args: 'nuxt,build', out: '.output,dist' },
  { fw: 'qwik', fixture: 'qwik-test.zip', exec: 'npx', args: 'vite,build', out: 'dist,server' },
];

describe.skipIf(!enabled)('P13c — framework production builds', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  for (const c of CASES) {
    it(`${c.fw}: build produces real artifacts`, async (ctx) => {
      if (!enabled) { ctx.skip('needs WC_RUN_BROWSER_BOOT=1 + playwright'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, args: [] });
      try {
        const bctx = await browser.newContext();
        bctx.setDefaultTimeout(600_000);
        const page = await bctx.newPage();
        page.on('pageerror', (e) => console.error(`[${c.fw}:pageerror]`, e.message));
        const url = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`
          + `?fixture=${c.fixture}&exec=${c.exec}&args=${c.args}&out=${encodeURIComponent(c.out)}`;
        await page.goto(url, { waitUntil: 'domcontentloaded' });

        const r = await waitForPageResult<BuildResult>(page, {
          timeoutMs: 540_000, pollMs: 1000, label: `p13c-${c.fw}`,
        });
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}]`, JSON.stringify({
          buildExit: r.buildExit, provExit: r.provExit, wasmNodePresent: r.wasmNodePresent,
          producedDirs: r.producedDirs, artifacts: r.artifacts,
        }).slice(0, 900));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] prov`, (r.provLogTail ?? '<none>').slice(-700));
        console.log(`[p13c-${c.fw}] versions`, JSON.stringify((r as unknown as { versions?: unknown }).versions ?? '<none>'));
        console.log(`[p13c-${c.fw}] provErr`, JSON.stringify((r as unknown as { provErrLines?: unknown }).provErrLines ?? '<none>').slice(0, 1500));
        console.log(`[p13c-${c.fw}] errLines`, JSON.stringify(r.buildErrLines ?? [], null, 1).slice(0, 1800));
        // The build log, ALWAYS. It was previously reachable only through the
        // exit-code assertion's message, so the three frameworks that exit 0
        // and emit nothing — precisely the ones that need explaining — printed
        // no log at all. Same "captured but never shown" trap that hid Nuxt's
        // hmrOk for months.
        // eslint-disable-next-line no-console
        // P13c: the handle lifecycle immediately before the runtime declared
        // itself idle. Printed as the FULL tail of matching lines, not a slice
        // of the middle — the question is specifically what happened last.
        for (const l of (r.buildLogTail ?? '').split('\n').filter((x) => x.includes('[wc-esb]')).slice(-12)) {
          // eslint-disable-next-line no-console
          console.log(`[p13c-${c.fw}] mod ${l.trim()}`);
        }
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] vfsTrace`, JSON.stringify((r as unknown as { vfsTrace?: unknown }).vfsTrace ?? '<none>').slice(0, 2500));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] esbuildProbe`, JSON.stringify((r as unknown as { esbuildProbe?: unknown }).esbuildProbe ?? '<none>'));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] argv`, JSON.stringify((r as unknown as { argvProbe?: unknown }).argvProbe ?? '<none>'));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] entry`, JSON.stringify(
          (r.buildLogTail ?? '').split('\n').filter((l) => l.includes('[wc-entry')),
        ));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] bin`, JSON.stringify((r as unknown as { binList?: unknown }).binList ?? '<none>'));
        // eslint-disable-next-line no-console
        console.log(`[p13c-${c.fw}] buildLog`, JSON.stringify((r.buildLogTail ?? '<none>').slice(-1500)));

        expect(r.buildExit, `${c.fw} build exit != 0; log=${(r.buildLogTail ?? '').slice(-800)}`).toBe(0);
        expect(
          r.producedDirs && r.producedDirs.length,
          `${c.fw} produced NO output directory. exit 0 is not evidence — ` +
          `artifacts=${JSON.stringify(r.artifacts)}`,
        ).toBeTruthy();
      } finally {
        await browser.close();
      }
    }, 660_000);
  }
});
