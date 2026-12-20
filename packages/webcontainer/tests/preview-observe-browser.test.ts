/**
 * Preview observation in a real browser, and on Node through Playwright.
 *
 * Browser rows: demo/reference/preview-observe-browser.html boots a
 * container (sandboxed, then same-realm), starts a guest server whose page
 * logs, throws, rejects, fetches and renders, and observes it: fetchPreview,
 * openPreview (a hidden page), previewLogs, previewDom, screenshotPreview
 * (pixels sampled from the PNG), and an iframe the page creates itself read
 * through `frame`. Both modes must give the same, documented answers.
 *
 * Node row: a same-realm container in this process, its preview loaded in
 * headless Chromium by the Playwright backend: real screenshot, console and
 * network from Playwright's own events.
 *
 * Skips visibly when Playwright, Chromium or the demo page is missing.
 * WC_REQUIRE_BROWSER_PARITY=1 turns the browser-row skip into a failure.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { resolve as resolvePath, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { pngSize } from '../src/preview-observer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'preview-observe-browser.html';
const playwrightAvailable = existsSync(resolvePath(__dirname, '../../../node_modules/playwright'));
const pagePresent = existsSync(`${DEMO_DIR}/${TEST_PAGE}`) && existsSync(`${DEMO_DIR}/node_modules`);
const enabled = playwrightAvailable && pagePresent;
const required = process.env.WC_REQUIRE_BROWSER_PARITY === '1';
const HOST = '127.0.0.1';

type Probes = Record<string, unknown>;
interface PageResult { ok?: boolean; probes: Probes; log: string[] }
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

let vite: { proc: ChildProcess; port: number } | null = null;
let browser: BrowserLike | null = null;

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

async function chromiumUsable(): Promise<boolean> {
  if (!playwrightAvailable) return false;
  try {
    const { chromium } = await import('playwright');
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

describe('preview observation in a real browser', () => {
  beforeAll(async () => {
    if (!enabled) return;
    execSync('npm run build', { cwd: resolvePath(__dirname, '..'), stdio: 'ignore' });
    const port = await freePort();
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

  async function run(mode: 'isolated' | 'same-realm'): Promise<PageResult> {
    const context = await browser!.newContext();
    try {
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (e) => pageErrors.push(e.message.slice(0, 200)));
      await page.goto(`http://${HOST}:${vite!.port}/${TEST_PAGE}?mode=${mode}`, { waitUntil: 'domcontentloaded' });
      try {
        await page.waitForFunction(() => {
          const t = document.getElementById('result')?.textContent ?? '';
          return t.startsWith('{') && 'ok' in JSON.parse(t);
        }, undefined, { timeout: 400_000, polling: 500 });
      } catch { /* report what the page got to */ }
      const text = await page.evaluate(() => document.getElementById('result')?.textContent ?? '');
      const parsed: PageResult = text.startsWith('{') ? JSON.parse(text) : { probes: {}, log: [text] };
      if (pageErrors.length) parsed.log = [...(parsed.log ?? []), ...pageErrors.map((e) => 'pageerror: ' + e)];
      return parsed;
    } finally {
      await context.close();
    }
  }

  function expectDocumented(p: Probes): void {
    expect(p['server-ready']).toBe(true);
    expect(p['fetchPreview html']).toEqual({ status: 200, encoding: 'text', type: 'text/html; charset=utf-8', hasTitle: true, noObserver: true });
    expect(p['fetchPreview bytes']).toEqual({ encoding: 'base64', bytes: [0, 1, 254, 255] });
    expect(p['fetchPreview 404']).toBe(404);
    expect(p['fetchPreview no server']).toBe('ERR_PREVIEW_NO_SERVER');
    expect(p['openPreview']).toEqual({ instrumented: true, title: 'Observe me', backend: 'iframe', size: [400, 300], path: '/' });
    expect(p['previewLogs']).toEqual({
      capturing: true,
      consoleHas: ['log:observe-log 42 {a: 1}', 'warn:observe-warn', 'info:observe-data 7'],
      consoleLocation: 'has-location',
      errors: ['uncaught:observe-uncaught', 'unhandledrejection:observe-rejection'],
      fetchOk: true, fetch404: true, imageFailed: true, imageOk: true, navigation: true, pageLoad: true,
      seqIncreasing: true, sincePaging: 0, eventsMatch: true, json: true,
    });
    expect(p['previewDom selector']).toEqual({ content: '<div id="app" class="mark">rendered-by-script</div>', matched: 1, format: 'html' });
    expect(p['previewDom text']).toBe(true);
    expect(p['previewDom document']).toEqual({ doctype: true, rendered: true, observerTagGone: true, title: 'Observe me' });
    expect(p['previewDom bad selector']).toBe('ERR_PREVIEW_BAD_ARGUMENT');
    expect(p['screenshotPreview']).toEqual({
      mimeType: 'image/png', renderer: 'dom-svg', fidelity: 'approximate', size: [400, 300],
      red: true, blue: true, white: true, hasNotes: true,
    });
    expect(p['screenshotPreview scale 2']).toEqual([800, 600]);
    expect(p['embedder frame']).toEqual({ newRecords: true, dom: '<div id="app" class="mark">rendered-by-script</div>', onePage: true });
    expect(p['closePreview']).toBe(1);
    expect(p['after teardown']).toBe('ERR_PREVIEW_TORN_DOWN');
  }

  const test = (name: string, fn: () => Promise<void>, timeout: number) =>
    it(name, async (ctx) => {
      if (!enabled) {
        if (required) throw new Error('WC_REQUIRE_BROWSER_PARITY=1 but playwright or demo/reference is missing');
        return ctx.skip('playwright or demo/reference (with node_modules) missing — preview observation browser rows skipped');
      }
      await fn();
    }, timeout);

  test('sandboxed and same-realm boots observe the same page the same way', async () => {
    const isolated = await run('isolated');
    const sameRealm = await run('same-realm');
    const detail = JSON.stringify({ isolated, sameRealm }, null, 1);
    expect(sameRealm.ok, `same-realm did not finish: ${detail}`).toBe(true);
    expect(isolated.ok, `sandboxed did not finish: ${detail}`).toBe(true);
    expectDocumented(sameRealm.probes);
    expect(isolated.probes, 'the sandbox answers differently from same-realm').toEqual(sameRealm.probes);
  }, 900_000);
});

describe('preview observation on Node, through Playwright', () => {
  let usable = false;
  let c: WebContainer | null = null;
  const PORT = 3520;

  beforeAll(async () => {
    usable = await chromiumUsable();
    if (!usable) return;
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    c = (await WebContainer.boot()) as WebContainer;
    await c.fs.writeFile('server.js', [
      "const http = require('http');",
      "const PAGE = '<!doctype html><html><head><title>Node observed</title><style>body{margin:0}#box{width:50px;height:50px;background:red}</style></head>' +",
      "  '<body><div id=\"box\"></div><div id=\"app\">static</div><script>console.log(\"node-log\", 1); document.getElementById(\"app\").textContent = \"from-script\"; fetch(\"/api\").then(r => r.text()).then(t => console.warn(\"api:\" + t)); setTimeout(() => { throw new Error(\"node-uncaught\"); }, 5);</scr' + 'ipt></body></html>';",
      'http.createServer((req, res) => {',
      "  if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }",
      "  if (req.url === '/api') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pong'); return; }",
      "  res.writeHead(404); res.end('nope');",
      `}).listen(${PORT}, () => console.log('LISTENING'));`,
    ].join('\n'));
    const proc = await c.spawn('node', ['server.js']);
    const reader = proc.output.getReader();
    let out = '';
    while (!out.includes('LISTENING')) {
      const { done, value } = await reader.read();
      if (done) break;
      out += value;
    }
    reader.releaseLock();
    proc.output.pipeTo(new WritableStream()).catch(() => {});
  }, 60_000);

  afterAll(() => c?.teardown());

  it('loads the page in Chromium: logs, DOM and a real screenshot', async (ctx) => {
    if (!usable) return ctx.skip('playwright with an installed Chromium is missing — Node observation row skipped');
    const info = await c!.openPreview(PORT, '/', { width: 320, height: 240 });
    expect(info).toMatchObject({ backend: 'playwright', instrumented: true, title: 'Node observed', width: 320, height: 240 });
    await new Promise((r) => setTimeout(r, 500));
    const logs = await c!.previewLogs(PORT);
    expect(logs.capturing).toBe(true);
    const texts = logs.records.filter((r) => r.kind === 'console').map((r) => (r as { text: string }).text);
    expect(texts).toEqual(expect.arrayContaining(['node-log 1', 'api:pong']));
    expect(logs.records.some((r) => r.kind === 'error' && r.message.includes('node-uncaught'))).toBe(true);
    expect(logs.records.some((r) => r.kind === 'network' && r.url.endsWith('/api') && r.status === 200)).toBe(true);
    expect(logs.records.every((r) => r.source === 'playwright')).toBe(true);

    const dom = await c!.previewDom(PORT, undefined, { selector: '#app' });
    expect(dom.content).toBe('<div id="app">from-script</div>');

    const shot = await c!.screenshotPreview(PORT);
    expect(shot).toMatchObject({ renderer: 'playwright', fidelity: 'pixels', mimeType: 'image/png', width: 320, height: 240 });
    expect(pngSize(Uint8Array.from(Buffer.from(shot.data, 'base64')))).toEqual({ width: 320, height: 240 });

    const wide = await c!.screenshotPreview(PORT, undefined, { width: 500, height: 100 });
    expect([wide.width, wide.height]).toEqual([500, 100]);
    await c!.closePreview(PORT);
    expect((await c!.previewLogs(PORT)).capturing).toBe(false);
  }, 120_000);
});
