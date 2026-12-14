/**
 * Real-browser two-tab SharedWorker proof (R7 browser side).
 *
 * Node-side scaffolding test (tests/shared-worker.test.ts) used
 * MessageChannel to simulate the SharedWorker port pair. This is
 * the real thing: Vite serves demo/reference/shared-worker-multitab.html +
 * demo/reference/shared-worker.js, Playwright opens it in TWO Chromium
 * tabs, and verifies the cross-tab contract end-to-end:
 *
 *   1. Both tabs connect to the SAME SharedWorker instance
 *      (hello-ack carries a stable instanceId shared across).
 *   2. Tab A's fs-write triggers an `output-chunk` broadcast
 *      observed by tab B (pid=-1, payload mentions the path).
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

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'shared-worker-multitab.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && existsSync(`${DEMO_DIR}/shared-worker.js`)
  && optedIn;

interface ViteCtx { proc: ChildProcess; port: number; }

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

describe.skipIf(!enabled)('SharedWorker multi-tab in real browser (R7 browser side)', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  it('two Chromium tabs share one SharedWorker (instanceId + cross-tab broadcast)', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      const ctx = await browser.newContext();
      // Surface page errors so failures point at WHAT broke
      // inside the browser, not just "test timed out".
      ctx.on('page', (page) => {
        page.on('pageerror', (err) => {
          // eslint-disable-next-line no-console
          console.error('[browser:pageerror]', err.message);
        });
      });

      const url = `http://127.0.0.1:${vite.port}/${TEST_PAGE}`;
      const pageA = await ctx.newPage();
      const pageB = await ctx.newPage();
      await pageA.goto(`${url}?tab=A`, { waitUntil: 'domcontentloaded' });
      await pageB.goto(`${url}?tab=B`, { waitUntil: 'domcontentloaded' });

      const waitForAck = async (page: import('playwright').Page) => {
        const h = await page.waitForFunction(() => {
          const el = document.getElementById('state');
          if (!el) return null;
          try {
            const s = JSON.parse(el.textContent ?? '');
            const ack = (s.events ?? []).find(
              (e: { type: string }) => e.type === 'hello-ack',
            );
            return ack ? s : null;
          } catch { return null; }
        }, { timeout: 45_000, polling: 200 });
        return await h.jsonValue() as {
          tabId: string;
          events: Array<{ type: string; instanceId?: string; pid?: number; data?: string }>;
        };
      };

      const stateA = await waitForAck(pageA);
      const stateB = await waitForAck(pageB);
      const ackA = stateA.events.find((e) => e.type === 'hello-ack');
      const ackB = stateB.events.find((e) => e.type === 'hello-ack');
      expect(ackA, `tab A never got hello-ack: ${JSON.stringify(stateA).slice(0, 300)}`).toBeTruthy();
      expect(ackB, `tab B never got hello-ack: ${JSON.stringify(stateB).slice(0, 300)}`).toBeTruthy();
      expect(ackA!.instanceId, 'instanceId must match across tabs').toBe(ackB!.instanceId);

      // Cross-tab broadcast: tab A writes a file, tab B observes
      // the fs-write broadcast (output-chunk with pid=-1).
      await pageA.evaluate(() => {
        (window as unknown as { wcSend: (m: unknown) => void }).wcSend({
          type: 'fs-write-file',
          rpcId: 7,
          path: '/tmp/from-tab-A.txt',
          contents: 'hello-from-A',
        });
      });
      const h = await pageB.waitForFunction(() => {
        const el = document.getElementById('state');
        if (!el) return null;
        try {
          const s = JSON.parse(el.textContent ?? '');
          const fired = (s.events ?? []).find((e: { type: string; pid?: number; data?: string }) =>
            e.type === 'output-chunk' && e.pid === -1 && (e.data ?? '').includes('from-tab-A.txt'),
          );
          return fired ? s : null;
        } catch { return null; }
      }, { timeout: 15_000, polling: 200 });
      const broadcastState = await h.jsonValue() as {
        events: Array<{ type: string; data?: string }>;
      };
      const seen = broadcastState.events.find((e) =>
        e.type === 'output-chunk' && (e.data ?? '').includes('from-tab-A.txt'),
      );
      expect(seen, 'tab B did not observe tab A\'s fs-write broadcast').toBeTruthy();
    } finally {
      await browser.close();
    }
  }, 120_000);
});
