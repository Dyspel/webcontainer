/**
 * P25 — real-stack capability rows: the tool ports Dyspel actually runs
 * inside the container.
 *
 * Surface (from monorepo/apps/frontend usage + dys-mcp's tool list):
 *   git          kernel builtin, spawned — first BROWSER-path coverage
 *                (unit tests drive the handler directly; this goes
 *                spawn → dispatcher → builtin → VFS)
 *   forge        real compile via the @foundry-webc/forge-lite host addon +
 *                EVM wasm; artifact bytecode asserted, not just exit 0
 *   cast         known-answer conversions (to-hex 255 → 0xff; keccak format)
 *   anvil        local EVM node + REAL in-container JSON-RPC round trip
 *                (eth_chainId must be 0x7a69, eth_blockNumber 0x0)
 *   era          anvil-zksync (EraVM) fully in-container + RPC round trip
 *   cc-wasm      the Claude Code CLI (13 MB bundle) booted in-container per
 *                docs/cc-wasm-install.md's recipe; offline smoke
 *                (--version/--help). Skips with reason on hosts where the
 *                bundle is not staged.
 *
 * Every row asserts TOOL-DISTINCT computed output — a version banner alone
 * proves the dispatcher, not the tool.
 *
 * Fixtures: scripts/build-real-stack-fixture.mjs assembles
 * demo/real-stack-test.zip (container side) and demo/real-stack-host-addon/
 * (page side) from repo-vendored assets + the era tgz.
 *
 * Opt-in via WC_RUN_BROWSER_BOOT=1 (browser row; see P7a).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForPageResult } from './helpers/browser-result.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo');
const TEST_PAGE = 'real-stack-browser.html';
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const fixturesBuilt = existsSync(`${DEMO_DIR}/real-stack-test.zip`)
  && existsSync(`${DEMO_DIR}/real-stack-host-addon/forge-lite/dist/index.js`);
const enabled = optedIn && playwrightAvailable && fixturesBuilt;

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

interface ToolResult {
  ok: boolean; tool?: string; stage?: string; err?: string;
  [k: string]: unknown;
}

const TOOLS = ['git', 'forge', 'cast', 'anvil', 'era'] as const;

describe.skipIf(!enabled)('P25 — real-stack tool ports in the container', () => {
  let vite: ViteCtx;
  beforeAll(async () => { vite = await bootVite(); }, 60_000);
  afterAll(async () => { if (vite) await tearDownVite(vite); });

  for (const tool of TOOLS) {
    it(`${tool}: real workflow produces tool-distinct output`, async (ctx) => {
      if (!enabled) { ctx.skip('opt-in: WC_RUN_BROWSER_BOOT=1 + fixtures built (scripts/build-real-stack-fixture.mjs)'); return; }
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ headless: true, args: [] });
      try {
        const bctx = await browser.newContext();
        bctx.setDefaultTimeout(560_000);
        const page = await bctx.newPage();
        page.on('pageerror', (e) => console.error(`[${tool}:pageerror]`, e.message));
        await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?tool=${tool}`, { waitUntil: 'domcontentloaded' });

        const r = await waitForPageResult<ToolResult>(page, { timeoutMs: 540_000, pollMs: 1000, label: `p25-${tool}` });
        // eslint-disable-next-line no-console
        console.log(`[p25-${tool}]`, JSON.stringify(r).slice(0, 900));

        expect(r.ok, `${tool} real-stack row failed: ${JSON.stringify(r).slice(0, 700)}`).toBe(true);
      } finally {
        await browser.close();
      }
    }, 600_000);
  }

  it('cc-wasm: Claude Code CLI boots in-container (--version/--help)', async (ctx) => {
    // Conditional on the bundle being staged (build-real-stack-fixture.mjs
    // copies it from the monorepo when present; 13 MB, committed like the
    // other large fixtures). Absent bundle = skip with reason, never a
    // silent pass.
    if (!enabled) { ctx.skip('opt-in: WC_RUN_BROWSER_BOOT=1 + fixtures built'); return; }
    if (!existsSync(`${DEMO_DIR}/cc-wasm/webcontainers.js.bin`)) {
      ctx.skip('cc-wasm bundle not staged on this host (scripts/build-real-stack-fixture.mjs)'); return;
    }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, args: [] });
    try {
      const bctx = await browser.newContext();
      bctx.setDefaultTimeout(560_000);
      const page = await bctx.newPage();
      page.on('pageerror', (e) => console.error('[ccwasm:pageerror]', e.message));
      // The first run died with 'Execution context was destroyed … navigation'
      // at ~15s: something in the bundle navigates the page under same-realm.
      // Record every navigation target so the culprit is named, not guessed.
      page.on('framenavigated', (f) => console.log('[ccwasm:nav]', f.url()));
      page.on('console', (m) => { const t = m.text(); if (/wc-render|error/i.test(t)) console.log('[ccwasm:console]', t.slice(0, 180)); });
      await page.goto(`http://127.0.0.1:${vite.port}/${TEST_PAGE}?tool=ccwasm`, { waitUntil: 'domcontentloaded' });
      const r = await waitForPageResult<ToolResult>(page, { timeoutMs: 540_000, pollMs: 1000, label: 'p25-ccwasm' });
      // eslint-disable-next-line no-console
      console.log('[p25-ccwasm]', JSON.stringify(r).slice(0, 900));
      expect(r.ok, `cc-wasm boot failed: ${JSON.stringify(r).slice(0, 700)}`).toBe(true);
    } finally {
      await browser.close();
    }
  }, 600_000);
});
