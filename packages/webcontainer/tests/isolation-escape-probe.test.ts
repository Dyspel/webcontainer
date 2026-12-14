/**
 * P1c security proof — the isolation sandbox actually contains attacker code.
 *
 * A real Chromium tab loads demo/reference/isolation-escape-probe.html, which plants
 * host-origin secrets and boots the REAL sandbox (same srcdoc + sandbox
 * attributes as the default WebContainer.boot()) running attacker code that
 * tries to read parent cookies, localStorage, DOM, top.location, and
 * same-origin fetch. Every attempt must be blocked by the browser.
 *
 * Prerequisites on disk (playwright + the demo page + a served host
 * secret) — otherwise the test visibly skips. Runs under the same harness
 * as the other browser-boot tests.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'isolation-escape-probe.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright')
);
const enabled = playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`);

interface ViteCtx {
  proc: ChildProcess;
  port: number;
}

async function bootVite(): Promise<ViteCtx> {
  // Vite plugin injects a /escape-secret endpoint on the HOST origin so the
  // guest's cross-origin fetch has a real thing to (fail to) read.
  const proc = spawn('npx', ['vite', '--port', '0'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('vite start timeout')), 30_000);
    proc.stdout!.on('data', (d: Buffer) => {
      const m = d.toString().match(/localhost:(\d+)/);
      if (m) { clearTimeout(t); resolve(Number(m[1])); }
    });
    proc.on('exit', (c) => reject(new Error(`vite exited ${c}`)));
  });
  return { proc, port };
}

let vite: ViteCtx | null = null;

beforeAll(async () => {
  if (!enabled) return;
  // The demo resolves @dyspel/webcontainer to built dist/, so stale dist
  // would test old code. Rebuild it (tsc, ~5s) before booting the page.
  execSync('npm run build', {
    cwd: resolvePath(__dirname, '..'),
    stdio: 'ignore',
  });
  vite = await bootVite();
}, 90_000);

afterAll(() => {
  vite?.proc.kill('SIGKILL');
});

describe('P1c: isolation sandbox contains attacker code', () => {
  it('every host-escape attempt is blocked by the browser', async (ctx) => {
    if (!enabled) {
      return ctx.skip(
        'playwright or demo/reference/isolation-escape-probe.html missing — browser escape probe skipped'
      );
    }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${vite!.port}/${TEST_PAGE}`, {
        waitUntil: 'domcontentloaded',
      });
      const raw = await page.waitForFunction(
        () => {
          const t = document.getElementById('result')?.textContent ?? '';
          return t && t !== 'PENDING' ? t : null;
        },
        undefined,
        { timeout: 20_000 }
      );
      const result = JSON.parse((await raw.jsonValue()) as string) as {
        status: string;
        results: Array<{ name: string; escaped: boolean; blockedBy?: string }>;
      };
      // Every probe reported, none escaped.
      expect(result.status).toBe('CONTAINED');
      expect(result.results.length).toBeGreaterThanOrEqual(6);
      for (const r of result.results) {
        expect(r.escaped, `${r.name} must be blocked, got escaped=${r.escaped}`).toBe(false);
      }
    } finally {
      await browser.close();
    }
  }, 40_000);
});
