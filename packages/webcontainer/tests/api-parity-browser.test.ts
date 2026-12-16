/**
 * The public API answers the same under the default sandboxed boot and
 * under `isolation: 'same-realm'`, in a real browser.
 *
 * demo/reference/api-parity-browser.html runs one group of calls per page
 * load in the mode it is given. For every group this test loads it in both
 * modes, each in a fresh browser context, and asserts two things:
 *
 *   1. the two modes return the same results, value for value;
 *   2. those results are the documented ones, so two modes broken the same
 *      way do not pass.
 *
 * Everything here was found broken in 0.1.0-rc.1 by a probe of the
 * published package: a teardown() that never resolved, fs, spawn and boot
 * options the sandbox dropped, events it never forwarded, rm({ force })
 * and relative spawn cwd broken in both modes, no port close event.
 *
 * Runs in the default suite when Playwright and the demo page are present,
 * and skips visibly otherwise. WC_REQUIRE_BROWSER_PARITY=1 (the release
 * workflow sets it) turns that skip into a failure.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { resolve as resolvePath, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'api-parity-browser.html';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const pagePresent = existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && existsSync(`${DEMO_DIR}/node_modules`);
const enabled = playwrightAvailable && pagePresent;
const required = process.env.WC_REQUIRE_BROWSER_PARITY === '1';

type Probes = Record<string, unknown>;
interface PageResult { ok?: boolean; status?: string; probes: Probes; log: string[] }

let vite: { proc: ChildProcess; port: number } | null = null;
const HOST = '127.0.0.1';

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, HOST, () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => res(port));
    });
  });
}
// Structural, so the type check does not need playwright's types.
interface BrowserLike {
  newContext(): Promise<{
    newPage(): Promise<{
      on(event: 'pageerror', fn: (e: Error) => void): void;
      goto(url: string, opts: { waitUntil: 'domcontentloaded' }): Promise<unknown>;
      waitForFunction(fn: () => boolean, arg: undefined, opts: { timeout: number; polling: number }): Promise<unknown>;
      evaluate<T>(fn: () => T): Promise<T>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}
let browser: BrowserLike | null = null;

beforeAll(async () => {
  if (!enabled) return;
  // The demo consumes the package through a file: link, i.e. its dist/.
  execSync('npm run build', { cwd: resolvePath(__dirname, '..'), stdio: 'ignore' });
  // A fixed host and port, polled over HTTP: the banner's wording depends on
  // how the machine resolves localhost, so it is not parsed.
  const port = await freePort();
  // Its own process group: npx starts vite as a child, and killing npx alone
  // leaves vite running after the test.
  const proc = spawn('npx', ['vite', '--host', HOST, '--port', String(port), '--strictPort'], {
    cwd: DEMO_DIR, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  vite = { proc, port };
  let output = '';
  let exited: number | null | undefined;
  proc.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
  proc.stderr!.on('data', (d: Buffer) => { output += d.toString(); });
  proc.on('exit', (c) => { exited = c; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited !== undefined) throw new Error(`vite exited ${exited}:\n${output}`);
    try {
      if ((await fetch(`http://${HOST}:${port}/${TEST_PAGE}`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`vite did not answer on ${HOST}:${port} within 60 s:\n${output}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  const { chromium } = await import('playwright');
  browser = (await chromium.launch({ headless: true })) as unknown as BrowserLike;
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (vite?.proc.pid) {
    try { process.kill(-vite.proc.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
});

/**
 * Load `group` in a fresh context. With `after`, the same tab first loads
 * those groups and then navigates on: the page that booted the first
 * container is gone, as after a reload.
 */
async function runGroup(mode: 'isolated' | 'same-realm', group: string, timeoutMs: number, after: string[] = []): Promise<PageResult> {
  const context = await browser!.newContext();
  try {
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message.slice(0, 200)));
    for (const g of [...after, group]) {
      await page.goto(`http://${HOST}:${vite!.port}/${TEST_PAGE}?mode=${mode}&group=${g}`, { waitUntil: 'domcontentloaded' });
      try {
        await page.waitForFunction(() => {
          const t = document.getElementById('result')?.textContent ?? '';
          if (!t.startsWith('{')) return false;
          return 'ok' in JSON.parse(t);
        }, undefined, { timeout: timeoutMs, polling: 500 });
      } catch {
        /* fall through: report whatever the page got to */
      }
    }
    const text = await page.evaluate(() => document.getElementById('result')?.textContent ?? '');
    const parsed: PageResult = text.startsWith('{') ? JSON.parse(text) : { probes: {}, log: [text] };
    if (pageErrors.length) parsed.log = [...(parsed.log ?? []), ...pageErrors.map((e) => 'pageerror: ' + e)];
    return parsed;
  } finally {
    await context.close();
  }
}

/** Both modes, then: finished, identical, and equal to `expected`. */
async function checkGroup(group: string, expected: (p: Probes) => void, timeoutMs = 120_000, after: string[] = []): Promise<void> {
  const isolated = await runGroup('isolated', group, timeoutMs, after);
  const sameRealm = await runGroup('same-realm', group, timeoutMs, after);
  const detail = JSON.stringify({ isolated, sameRealm }, null, 1);
  expect(sameRealm.ok, `same-realm '${group}' did not finish: ${detail}`).toBe(true);
  expect(isolated.ok, `sandboxed '${group}' did not finish: ${detail}`).toBe(true);
  expect(isolated.probes, `'${group}': the sandbox answers differently from same-realm`).toEqual(sameRealm.probes);
  expected(sameRealm.probes);
}

describe('public API parity: sandboxed boot vs same-realm, real browser', () => {
  const test = (name: string, fn: () => Promise<void>, timeout: number) =>
    it(name, async (ctx) => {
      if (!enabled) {
        if (required) throw new Error('WC_REQUIRE_BROWSER_PARITY=1 but playwright or demo/reference is missing');
        return ctx.skip('playwright or demo/reference (with node_modules) missing — browser parity skipped');
      }
      await fn();
    }, timeout);

  test('boot options: workdirName and previewUrlFormat', () => checkGroup('options', (p) => {
    expect(p['container.workdir']).toBe('/home/myapp');
    expect(p['pwd']).toBe('/home/myapp');
    expect(p['fs "/" is the named workdir']).toBe(true);
    expect(p['mount({ mountPoint }) is workdir-rooted']).toBe('A B ["b.txt"]');
    expect(p['previewUrl(3000)']).toBe('http://localhost:3000');
  }), 300_000);

  test('fs: writeFile encodings, mkdir return value, rm force, readdir options', () => checkGroup('fs', (p) => {
    expect(p['writeFile(str, "hex")']).toEqual([0xde, 0xad, 0xbe, 0xef]);
    expect(p['writeFile(str, { encoding: "base64" })']).toBe('hello');
    expect(p['mkdir({ recursive: true }) returns']).toBe('string:{workdir}/m1/m2');
    expect(p['rm({ force: true }) on a missing path']).toBe('resolved');
    expect(p['rm({ recursive: true, force: true }) on a missing path']).toBe('resolved');
    expect(p['rm() on a missing path still rejects']).toBe('rejected');
    expect(p['readdir({ withFileTypes: true })']).toEqual(['b.txt:file', 'h.bin:file', 'm1:dir']);
    expect(p['readdir("buffer")']).toEqual(['Uint8Array']);
  }), 300_000);

  test('spawn: output, timeout, signal and a relative cwd', () => checkGroup('spawn', (p) => {
    expect(p['output: false']).toBe('');
    expect(p['timeout: 800']).toEqual({ code: -1, within3s: true });
    expect(p['signal aborted after 500ms']).toBe(-1);
    expect(p['terminal size and resize() reach node']).toEqual({ code: 0, lines: ['RESIZE 50 20', 'SIGWINCH', 'START 33 11'] });
    expect(p['cwd "sub": pwd']).toBe('{workdir}/sub');
    expect(p['cwd "sub": ls']).toEqual({ code: 0, text: 'here.txt' });
    expect(p['cwd "sub": cat here.txt']).toEqual({ code: 0, text: 'HERE' });
    expect(p['cwd "sub": node process.cwd() and readdirSync(".")']).toBe('{workdir}/sub here.txt');
  }), 300_000);

  test('events: port open and close, server-ready URL, xdg-open, code', () => checkGroup('events', (p) => {
    expect(p['port: open, then close after kill()']).toEqual([
      '3301:open:{origin}/_container/3301/',
      '3301:close:{origin}/_container/3301/',
    ]);
    expect(p['port: open, then close after server.close()']).toEqual({ events: ['3302:open', '3302:close'], exit: 0 });
    expect(p['server-ready url']).toBe('{origin}/_container/3303/');
    expect(p['xdg-open']).toEqual({ fired: 'https://example.com/x', exit: 0 });
    const code = p['code'] as { fired: { type: string; ev: { files: { filepath: string }[] } } | null; exit: number };
    expect(code.exit).toBe(0);
    expect(code.fired?.type).toBe('open');
    expect(code.fired?.ev.files.map((f) => f.filepath.replace('{workdir}/', ''))).toEqual(['f.txt']);
  }), 300_000);

  test('forwardPreviewErrors: preview-message reaches the host', () => checkGroup('preview', (p) => {
    expect(p['preview-message from a preview page that throws']).toEqual({
      type: 'PREVIEW_UNCAUGHT_EXCEPTION',
      message: 'boom-from-preview',
    });
  }), 300_000);

  // The Service Worker refused init from any page but the first, so after a
  // reload of the host page every preview request hung.
  test('preview URLs still work after the host page reloads', () => checkGroup('preview', (p) => {
    expect(p['preview-message from a preview page that throws']).toEqual({
      type: 'PREVIEW_UNCAUGHT_EXCEPTION',
      message: 'boom-from-preview',
    });
  }, 120_000, ['options']), 400_000);

  test('forwardPreviewErrors: true also forwards rejections and console.error', () => checkGroup('preview-all', (p) => {
    expect(p['preview-message types with forwardPreviewErrors: true']).toEqual([
      'PREVIEW_CONSOLE_ERROR:ce-from-preview',
      'PREVIEW_UNCAUGHT_EXCEPTION:boom-from-preview',
      'PREVIEW_UNHANDLED_REJECTION:rej-from-preview',
    ]);
  }), 300_000);

  // Under the sandboxed boot the bridge had no upgrade handler: a preview
  // page's WebSocket (an HMR client, a live app) was closed with 1011.
  test('a preview page WebSocket reaches the guest server', () => checkGroup('ws', (p) => {
    expect(p['a WebSocket opened by a preview page reaches the guest server']).toEqual(['open', 'message:echo:ping', 'close']);
  }), 300_000);

  test("'error' event when the Service Worker fails to register", () => checkGroup('error', (p) => {
    expect(p["'error' event"]).toEqual({ startsRight: true, endsRight: true });
  }), 300_000);

  test('teardown: resolves, ends processes, fs rejects after, boot works again', () => checkGroup('teardown', (p) => {
    expect(p['second boot() without teardown']).toBe('THROWS: Only one WebContainer instance can be booted per page. Call teardown() on the existing instance first.');
    expect(p['the first instance still works']).toEqual({ code: 0, text: 'still' });
    expect(p['teardown()']).toEqual({ settled: 'resolved', within6s: true, iframesAfter: 0 });
    expect(p['a process running at teardown exits']).toBe(-1);
    expect(p['fs call after teardown']).toBe('THROWS: This WebContainer instance has been torn down. Boot a new instance.');
    expect(p['boot() again after teardown']).toEqual({ code: 0, text: 'again' });
  }), 400_000);
});
