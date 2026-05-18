/**
 * PG-4: head-to-head comparison.
 *
 * Mounts an identical fixture into BOTH a real StackBlitz WebContainer
 * (`@webcontainer/api` v1.6.4) AND our `@dyspel/webcontainer`, runs
 * 5 representative npm package require() probes in each, captures
 * the stdout of each, and reports per-package match/diff.
 *
 * Honest framing: this is not "we pass 100%". Wherever output diverges,
 * the divergence IS the finding. The test asserts the harness ran end
 * to end and prints the per-package summary; PG-4 in PARITY-EVIDENCE
 * cites the matched/total ratio + any divergences.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 + WC_RUN_SB_SIDE_BY_SIDE=1 (the
 * extra gate exists because @webcontainer/api boots a real StackBlitz
 * runtime which downloads its WASM from stackblitz.com; we don't want
 * to do that on every parity run).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'sb-side-by-side.html';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1' && process.env.WC_RUN_SB_SIDE_BY_SIDE === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/sb-side-by-side-test.zip`)
  && optedIn;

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

async function tearDownVite(ctx: ViteCtx): Promise<void> {
  ctx.proc.kill('SIGTERM');
  await new Promise((res) => setTimeout(res, 200));
}

describe.skipIf(!enabled)('PG-4: dyspel vs real StackBlitz head-to-head', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('mounts the same fixture into both, runs 5 require() probes, reports per-package match', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      ctx.setDefaultTimeout(420_000);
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

      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}`, { waitUntil: 'domcontentloaded' });

      const handle = await page.waitForFunction(() => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const parsed = JSON.parse(el.textContent ?? '');
          if (parsed && 'ok' in parsed) return parsed;
          if (parsed && 'findings' in parsed) return parsed;
          return null;
        } catch { return null; }
      }, { timeout: 400_000, polling: 1000 });

      const result = await handle.jsonValue() as {
        ok?: boolean;
        matches?: number;
        total?: number;
        findings?: Array<{ pkg: string; match: boolean; dyspel: { raw: string }; sb: { raw: string } }>;
        err?: string;
      };

      if (result.err) {
        throw new Error(`head-to-head harness failed: ${result.err}`);
      }

      // eslint-disable-next-line no-console
      console.log(`[sb-side-by-side] ${result.matches}/${result.total} packages matched`);
      for (const f of result.findings ?? []) {
        const tag = f.match ? '  ✓' : '  ✗';
        // eslint-disable-next-line no-console
        console.log(`${tag} ${f.pkg}: dyspel=${JSON.stringify(f.dyspel.raw).slice(0, 120)} sb=${JSON.stringify(f.sb.raw).slice(0, 120)}`);
      }

      // The harness ran end-to-end. We don't gate on 100% match — the
      // findings ARE the parity report. Per the PG-4 goal text: "ANY
      // divergence is logged as a finding, not silently averaged away".
      expect(result.findings, 'no per-package findings returned').toBeDefined();
      expect((result.findings ?? []).length, 'expected 5 probes').toBeGreaterThanOrEqual(5);
    } finally {
      await browser.close();
    }
  }, 480_000);
});
