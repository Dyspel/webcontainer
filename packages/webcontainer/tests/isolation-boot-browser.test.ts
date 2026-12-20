/**
 * P1c positive coverage — the DEFAULT (isolated) boot path works end to end
 * through npm install, in a real browser, over the RPC bridge.
 *
 * WebContainer.boot() with no isolation option runs the container in the
 * sandboxed opaque-origin iframe (isolated by default). This proves the
 * isolated pipeline for everything the opaque sandbox CAN do: boot, mount,
 * npm install (registry fetch from inside the sandbox), and require the
 * installed package. Full dev-server serving under opaque isolation is a
 * documented limit (docs/repros/P1c-vite-opaque-isolation.md) and is NOT
 * asserted here.
 *
 * Visible skip when playwright / the demo page are absent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'isolation-boot-browser.html';
const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright')
);
const enabled = playwrightAvailable && existsSync(`${DEMO_DIR}/${TEST_PAGE}`);

let vite: { proc: ChildProcess; port: number } | null = null;

beforeAll(async () => {
  if (!enabled) return;
  execSync('npm run build', { cwd: resolvePath(__dirname, '..'), stdio: 'ignore' });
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
  vite = { proc, port };
}, 90_000);

afterAll(() => { vite?.proc.kill('SIGKILL'); });

describe('P1c: isolated default boot round-trips mount/fs/spawn in a real browser', () => {
  it('boot() returns the isolated proxy and round-trips mount/fs/spawn over the sandbox', async (ctx) => {
    if (!enabled) {
      return ctx.skip('playwright or demo/reference/isolation-boot-browser.html missing — isolated boot e2e skipped');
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
          // The page starts at plain "PENDING" (not JSON) until its script
          // writes the first status; a parse that threw ended the wait on the
          // first poll instead of waiting. Not JSON yet means not done yet.
          if (!t || t[0] !== '{') return null;
          const p = JSON.parse(t);
          return p.status === 'DONE' || p.status === 'ERROR' ? t : null;
        },
        undefined,
        { timeout: 120_000 }
      );
      const result = JSON.parse((await raw.jsonValue()) as string) as {
        status: string;
        isolated?: boolean;
        mountReadBack?: string;
        spawnOut?: string;
        spawnExit?: number;
        domProbe?: unknown;
        error?: string;
        log?: string[];
      };
      expect(result.status, `guest error: ${result.error ?? ''} log=${JSON.stringify(result.log)}`).toBe('DONE');
      // The default boot in a browser realm MUST be the isolated proxy.
      expect(result.isolated).toBe(true);
      // mount + fs round-tripped through the real iframe sandbox...
      expect(result.mountReadBack).toBe('ISO_MOUNT_OK');
      // ...and a spawned node process streamed its stdout back over RPC.
      expect(result.spawnOut).toBe('WC_OK_42');
      expect(result.spawnExit).toBe(0);
      // P35, in the realm where `window` and `document` are the browser's own:
      // a guest program and a module that ASK get Node's answer; a module
      // that just uses them, and the global object, still have them.
      expect(result.domProbe).toEqual({
        own: ['undefined', 'undefined', 'undefined'],
        asks: ['undefined', 'undefined', 'undefined'],
        uses: ['function', true],
        onGlobal: ['object', 'object', 'object'],
      });
    } finally {
      await browser.close();
    }
  }, 140_000);
});
