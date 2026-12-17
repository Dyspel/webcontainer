/**
 * File-mode worker_threads on real threads, in a real browser.
 *
 * Milestones 3–4 of worker/real-file-workers.md, measured in both boot
 * modes: same-realm (the runtime source comes from the generated bundle
 * module) and the default sandboxed iframe (it comes from the source the
 * iframe booted with). The worker blocks on Atomics.wait — legal only off
 * the page's main thread — so a successful wait is the proof that it ran on
 * a real thread rather than cooperatively.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'real-file-worker-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const enabled = optedIn && playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`);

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

interface PageResult {
  ok?: boolean;
  exit?: number;
  err?: string;
  logTail?: string;
  result?: {
    code: number;
    got: Array<Record<string, unknown>>;
    parentWorkerType: string;
    fromThread: string | null;
  };
}

describe.skipIf(!enabled)('real file-mode worker_threads (browser)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) vite.proc.kill('SIGTERM'); });

  for (const iso of ['same-realm', 'default'] as const) {
    it(`${iso}: the worker runs on a real thread and shares only the kernel`, async (ctx) => {
      if (!enabled) { ctx.skip('opt-in: set WC_RUN_BROWSER_BOOT=1 (browser row)'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await (await browser.newContext()).newPage();
        page.on('pageerror', (e) => console.error(`[real-file-worker:${iso}:pageerror]`, e.message));
        const q = iso === 'same-realm' ? '?iso=same-realm' : '';
        await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}${q}`, { waitUntil: 'domcontentloaded' });
        const r = await waitForPageResult<PageResult>(page, { timeoutMs: 120_000, pollMs: 500, label: `real-file-worker-${iso}` });
        // eslint-disable-next-line no-console
        console.log(`[real-file-worker:${iso}]`, JSON.stringify({ exit: r.exit, err: r.err, result: r.result, logTail: r.result ? undefined : r.logTail }).slice(0, 4000));
        expect(r.err, 'page threw').toBeUndefined();
        expect(r.exit, `node exited non-zero: ${(r.logTail ?? '').slice(-800)}`).toBe(0);
        const res = r.result!;
        expect(res.got[0]).toMatchObject({
          isMainThread: false, blocked: 'waited', dep: 'dep-from-vfs', read: 'parent wrote this',
        });
        expect(res.got[0].waitedMs as number).toBeGreaterThanOrEqual(40);
        expect(res.got[1]).toEqual({ echo: 'ping' });
        expect(res.code, 'the worker exits once its port closes').toBe(0);
        expect(res.fromThread).toBe('thread wrote 3');
        // The thread replaced ITS globalThis.Worker; the parent's is untouched.
        expect(res.parentWorkerType).toBe('function');
      } finally {
        await browser.close();
      }
    }, 180_000);
  }
});
