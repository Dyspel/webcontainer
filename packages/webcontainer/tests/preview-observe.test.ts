/**
 * Preview observation without a browser: the pieces that decide what an
 * agent gets back, checked one by one.
 *
 *   - record shaping: a page can only hand the host known fields of known
 *     types and bounded size;
 *   - the bounded per-port buffer and its since / limit / tail queries;
 *   - the injected script, run for real against fake windows: what it
 *     records, that it answers its parent only, and its DOM operation;
 *   - the iframe backend end to end against that script, with fake
 *     windows standing in for the browser (origin and source checks);
 *   - Node without a browser: typed errors, never a hang;
 *   - same-realm container wiring.
 *
 * The real-browser path (Service Worker injection, hidden iframes, the
 * SVG screenshot) is tests/preview-observe-browser.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sanitizeRecord, PreviewLogBuffer, PreviewObserver, shapeDomResult, shapeScreenshotResult, pngSize,
  withObserverInjection, RECORD_LIMITS, type PreviewObserverHost, type PreviewLogRecord,
} from '../src/preview-observer.js';
import { buildObserverScript, injectObserverScript, OBSERVER_MARK, DOM_OP_SOURCE, OBSERVER_HELPERS_SOURCE } from '../src/preview-observer-script.js';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ctx = { port: 3000, pageId: 'p1', pageUrl: 'http://h.test/_container/3000/', source: 'page' as const };

describe('record shaping', () => {
  it('keeps known fields only, typed and capped', () => {
    const r = sanitizeRecord({
      kind: 'console', level: 'warn', text: 'x'.repeat(20_000), time: 5,
      location: { url: 'http://h.test/a.js', line: 3.7, column: 'nope' },
      extra: { evil: () => 1 }, __proto__: { polluted: true },
    }, ctx)!;
    expect(r).toEqual({
      ...ctx, time: 5, kind: 'console', level: 'warn', text: 'x'.repeat(RECORD_LIMITS.text) + '\u2026',
      location: { url: 'http://h.test/a.js', line: 3, column: 0 },
    });
    expect(Object.keys(r)).not.toContain('extra');
  });

  it('falls back for unknown values instead of trusting them', () => {
    expect(sanitizeRecord({ kind: 'console', level: 'shout', text: 7 }, ctx)).toMatchObject({ level: 'log', text: '' });
    expect(sanitizeRecord({ kind: 'error', errorType: 'weird', message: 'm' }, ctx)).toMatchObject({ errorType: 'uncaught', message: 'm' });
    expect(sanitizeRecord({ kind: 'network', initiator: 'magic', method: 'get; drop', status: 99999, url: 'u' }, ctx))
      .toMatchObject({ initiator: 'resource', method: 'GET', status: null, failed: false });
  });

  it('drops what is not a record', () => {
    for (const v of [null, 1, 'x', [], { kind: 'nope' }, { kind: 'page', event: 'explode' }]) {
      expect(sanitizeRecord(v, ctx)).toBeNull();
    }
  });

  it('marks network failures: no response, or status 400 and up', () => {
    const net = (o: object) => sanitizeRecord({ kind: 'network', url: 'u', ...o }, ctx) as Extract<PreviewLogRecord, { kind: 'network' }>;
    expect(net({ status: 200 }).failed).toBe(false);
    expect(net({ status: 404 }).failed).toBe(true);
    expect(net({ status: null, error: 'Failed to fetch' })).toMatchObject({ failed: true, error: 'Failed to fetch', status: null });
    expect(net({ status: null }).failed).toBe(false);
    expect(net({ durationMs: -1 }).durationMs).toBeNull();
    expect(net({ durationMs: 1.23456, size: 10.9 })).toMatchObject({ durationMs: 1.23, size: 10 });
  });
});

describe('PreviewLogBuffer', () => {
  const rec = (port: number, i: number, kind = 'console', level = 'log') =>
    sanitizeRecord({ kind, level, text: String(i), event: 'load' }, { ...ctx, port })!;

  it('numbers records across ports and evicts the oldest per port', () => {
    const b = new PreviewLogBuffer(3);
    for (let i = 1; i <= 5; i++) b.push(rec(1, i));
    b.push(rec(2, 6));
    const one = b.query(1);
    expect(one.records.map((r) => (r as { text: string }).text)).toEqual(['3', '4', '5']);
    expect(one.records.map((r) => r.seq)).toEqual([3, 4, 5]);
    expect(one.dropped).toBe(2);
    expect(b.query(2).records.map((r) => r.seq)).toEqual([6]);
    expect(b.lastSeq).toBe(6);
  });

  it('pages with since and limit, or takes the tail', () => {
    const b = new PreviewLogBuffer(100);
    for (let i = 1; i <= 10; i++) b.push(rec(1, i));
    const first = b.query(1, { limit: 4 });
    expect(first.records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(first).toMatchObject({ lastSeq: 4, hasMore: true });
    const next = b.query(1, { since: first.lastSeq, limit: 100 });
    expect(next.records.map((r) => r.seq)).toEqual([5, 6, 7, 8, 9, 10]);
    expect(next).toMatchObject({ lastSeq: 10, hasMore: false });
    expect(b.query(1, { since: 10 })).toMatchObject({ records: [], lastSeq: 10 });
    expect(b.query(1, { tail: 2 }).records.map((r) => r.seq)).toEqual([9, 10]);
  });

  it('filters by kind and console level', () => {
    const b = new PreviewLogBuffer();
    b.push(rec(1, 1, 'console', 'log'));
    b.push(rec(1, 2, 'console', 'error'));
    b.push(rec(1, 3, 'page'));
    expect(b.query(1, { kinds: ['page'] }).records.map((r) => r.kind)).toEqual(['page']);
    expect(b.query(1, { levels: ['error'] }).records.map((r) => r.seq)).toEqual([2, 3]);
  });

  it('counts records a page could not deliver', () => {
    const b = new PreviewLogBuffer();
    b.noteDropped(1, 7);
    b.noteDropped(1, -3);
    b.noteDropped(1, 1.5);
    expect(b.query(1).dropped).toBe(7);
    expect(() => new PreviewLogBuffer(0)).toThrow(RangeError);
  });
});

describe('script injection', () => {
  it('goes first in <head>, else after <html>, else after the doctype', () => {
    expect(injectObserverScript('<!doctype html><html lang="en"><head><meta charset="utf-8"></head></html>', 'S'))
      .toBe('<!doctype html><html lang="en"><head><script data-wc-preview-observer>S</script><meta charset="utf-8"></head></html>');
    expect(injectObserverScript('<html><body>x</body></html>', 'S')).toBe('<html><script data-wc-preview-observer>S</script><body>x</body></html>');
    expect(injectObserverScript('<!DOCTYPE html><p>x', 'S')).toBe('<!DOCTYPE html><script data-wc-preview-observer>S</script><p>x');
    expect(injectObserverScript('<header>no head</header>', 'S')).toBe('<script data-wc-preview-observer>S</script><header>no head</header>');
  });

  it('is idempotent and cannot close its own element', () => {
    const once = injectObserverScript('<head></head>', 'a("</script>")');
    expect(injectObserverScript(once, 'a("</script>")')).toBe(once);
    expect(once).toBe('<head><script data-wc-preview-observer>a("<\\/script>")</script></head>');
  });

  it('the page script parses', () => {
    expect(() => new Function(buildObserverScript())).not.toThrow();
  });

  it('withObserverInjection touches HTML only, and only while observing', async () => {
    const obs = new PreviewObserver(fakeHost(), { playwright: false });
    const html = withObserverInjection(async () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<head></head>' }), () => obs);
    const json = withObserverInjection(async () => ({ status: 200, headers: { 'Content-Type': 'application/json' }, body: '<head></head>' }), () => obs);
    expect((await html(0)).body).toBe('<head></head>');
    obs.enable();
    expect((await html(0)).body).toContain('data-wc-preview-observer');
    expect((await json(0)).body).toBe('<head></head>');
    obs.dispose();
    expect((await html(0)).body).toBe('<head></head>');
  });
});

// ─── The page script against fake windows ─────────────────────────────

interface Listener { (ev: unknown): void }
class FakeTarget {
  listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  addEventListener(type: string, fn: Listener, capture?: boolean) {
    const l = this.listeners.get(type) ?? [];
    l.push({ fn, capture: !!capture });
    this.listeners.set(type, l);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x.fn !== fn));
  }
  dispatch(type: string, ev: Record<string, unknown>) {
    let stopped = false;
    const e = { type, ...ev, stopImmediatePropagation: () => { stopped = true; } };
    const all = this.listeners.get(type) ?? [];
    for (const l of [...all.filter((x) => x.capture), ...all.filter((x) => !x.capture)]) {
      if (stopped) break;
      l.fn(e);
    }
    return e;
  }
}

/**
 * A fake page realm running the real observer script. Its `parent` is a
 * proxy of the host window: what the page posts arrives there with the page
 * as `source`, and what is posted into the page comes from that proxy.
 */
function fakePage(opts: { parent: FakeWindow | 'self'; href?: string; origin?: string }) {
  const href = opts.href ?? 'http://h.test/_container/3000/index.html';
  const u = new URL(href);
  const win = new FakeWindow(opts.origin ?? u.origin);
  if (opts.parent === 'self') {
    win.parent = win;
  } else {
    const host = opts.parent;
    const proxy = { origin: host.origin, postMessage: (d: unknown, o: string) => host.postMessage(d, o, win) };
    win.parent = proxy;
    win.defaultSender = proxy;
  }
  const doc = new FakeTarget() as FakeTarget & Record<string, unknown>;
  const body = { innerText: 'Hello\nWorld', textContent: 'HelloWorld' };
  const h1 = { outerHTML: '<h1 id="t">Hello</h1>', innerText: 'Hello' };
  Object.assign(doc, {
    currentScript: null, title: 'Fake title', readyState: 'complete', body,
    doctype: { name: 'html', publicId: '', systemId: '' },
    documentElement: { outerHTML: '<html><head></head><body><h1 id="t">Hello</h1></body></html>' },
    querySelectorAll: (sel: string) => {
      if (sel === '##') throw new SyntaxError('bad');
      return sel === 'h1' ? [h1] : [];
    },
  });
  const consoleCalls: unknown[][] = [];
  const pageConsole = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug', 'trace', 'assert']
    .map((k) => [k, (...a: unknown[]) => { consoleCalls.push([k, ...a]); }]));
  const fetchImpl = async (input: unknown) => {
    const url = String(input);
    if (url.includes('fail')) throw new TypeError('Failed to fetch');
    return { url: new URL(url, href).href, status: url.includes('missing') ? 404 : 200 };
  };
  Object.assign(win, {
    console: pageConsole, fetch: fetchImpl, setTimeout, location: { href, pathname: u.pathname, hostname: u.hostname, origin: u.origin },
    performance: { now: () => performance.now(), getEntriesByName: () => [], getEntriesByType: () => [] },
  });
  const script = buildObserverScript();
  new Function('window', 'document', 'location', 'console', 'PerformanceObserver', 'XMLHttpRequest', script)(
    win, doc, (win as unknown as { location: unknown }).location, pageConsole, undefined, undefined,
  );
  return { win, doc, consoleCalls };
}

interface Sender { origin: string; postMessage(d: unknown, o: string): void }
class FakeWindow extends FakeTarget {
  parent!: Sender;
  defaultSender: Sender | null = null;
  received: unknown[] = [];
  constructor(readonly origin: string) { super(); }
  /** Deliver like the browser: structured clone, with source and origin. */
  postMessage(data: unknown, _targetOrigin: string, from?: Sender) {
    const clone = structuredClone(data);
    this.received.push(clone);
    const source = from ?? this.defaultSender;
    this.dispatch('message', { data: clone, source, origin: source?.origin ?? 'null' });
  }
}

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const recordsOf = (w: FakeWindow) => w.received
  .filter((m): m is { kind: string; records: Array<Record<string, unknown>> } => !!m && (m as Record<string, unknown>).kind === 'records')
  .flatMap((m) => m.records);

describe('the injected script, run against fake windows', () => {
  it('records console calls with formatting and the caller location', async () => {
    const parent = new FakeWindow('http://h.test');
    const { win, consoleCalls } = fakePage({ parent });
    const c = (win as unknown as { console: Record<string, (...a: unknown[]) => void> }).console;
    c.log('n=%d s=%s', 42.9, 'str', { a: [1, 2] });
    c.error(new Error('boom'));
    c.assert(false, 'must hold');
    c.assert(true, 'not logged');
    await tick();
    expect(consoleCalls.map((x) => x[0])).toEqual(['log', 'error', 'assert', 'assert']);
    const recs = recordsOf(parent).filter((r) => r.kind === 'console');
    expect(recs.map((r) => [r.level, typeof r.text === 'string' ? (r.text as string).split('\n')[0] : r.text])).toEqual([
      ['log', 'n=42 s=str {a: [1, 2]}'],
      ['error', 'Error: boom'],
      ['error', 'Assertion failed: must hold'],
    ]);
    // Which frame is first under a test runner varies; browsers are covered
    // by the stack-parsing test below. Only the shape is checked here.
    const where = recs[0].location as { url: string; line: number } | undefined;
    if (where) expect(typeof where.line).toBe('number');
    const m = parent.received[0] as Record<string, unknown>;
    expect(m).toMatchObject({ [OBSERVER_MARK]: 1, kind: 'records', port: 3000, url: 'http://h.test/_container/3000/index.html' });
  });

  it('records fetch outcomes, uncaught errors and unhandled rejections', async () => {
    const parent = new FakeWindow('http://h.test');
    const { win } = fakePage({ parent });
    const f = (win as unknown as { fetch: (u: string, i?: object) => Promise<unknown> }).fetch;
    await f('/api/ok', { method: 'post' });
    await f('/missing');
    await f('/fail').catch(() => {});
    win.dispatch('error', { target: win, error: new Error('kaboom'), message: 'Uncaught Error: kaboom', filename: 'http://h.test/_container/3000/app.js', lineno: 7, colno: 3 });
    win.dispatch('unhandledrejection', { reason: { message: 'nope', stack: 'Error: nope\n    at x' } });
    win.dispatch('unhandledrejection', { reason: 42 });
    win.dispatch('error', { target: { nodeType: 1, localName: 'img', src: 'http://h.test/_container/3000/logo.png' } });
    await tick();
    const recs = recordsOf(parent);
    const net = recs.filter((r) => r.kind === 'network');
    expect(net.map((r) => [r.initiator, r.method, r.url, r.status, r.error ?? null])).toEqual([
      ['fetch', 'POST', 'http://h.test/api/ok', 200, null],
      ['fetch', 'GET', 'http://h.test/missing', 404, null],
      ['fetch', 'GET', 'http://h.test/fail', null, 'Failed to fetch'],
      ['resource', 'GET', 'http://h.test/_container/3000/logo.png', null, 'failed to load'],
    ]);
    const errs = recs.filter((r) => r.kind === 'error');
    expect(errs.map((r) => [r.errorType, r.message])).toEqual([
      ['uncaught', 'kaboom'], ['unhandledrejection', 'nope'], ['unhandledrejection', '42'],
    ]);
    expect(errs[0].location).toEqual({ url: 'http://h.test/_container/3000/app.js', line: 7, column: 3 });
  });

  it('answers ping and dom requests from its parent only', async () => {
    const parent = new FakeWindow('http://h.test');
    const { win } = fakePage({ parent });
    const stranger = new FakeWindow('http://evil.test');
    const guestSaw: unknown[] = [];
    win.addEventListener('message', (e) => guestSaw.push(e));
    // From the parent unless another sender is given.
    const ask = (from: FakeWindow | null, id: number, op: string, args: object = {}) =>
      win.postMessage({ [OBSERVER_MARK]: 1, kind: 'req', id, op, args }, '*', from ?? undefined);
    ask(stranger, 1, 'dom');
    ask(null, 2, 'ping');
    ask(null, 3, 'dom', { selector: 'h1' });
    ask(null, 4, 'dom', { text: true });
    ask(null, 5, 'dom', { selector: '##' });
    ask(null, 6, 'constructor');
    ask(null, 7, 'dom', { maxLength: 10 });
    await tick();
    const res = parent.received.filter((m) => (m as Record<string, unknown>).kind === 'res') as Array<Record<string, any>>;
    const byId = new Map(res.map((r) => [r.id, r]));
    expect(byId.has(1)).toBe(false);
    expect(byId.get(2)).toMatchObject({ ok: true, value: { url: 'http://h.test/_container/3000/index.html', title: 'Fake title' } });
    expect(byId.get(3)!.value).toMatchObject({ format: 'html', selector: 'h1', matched: 1, content: '<h1 id="t">Hello</h1>', truncated: false });
    expect(byId.get(4)!.value).toMatchObject({ format: 'text', content: 'Hello\nWorld' });
    expect(byId.get(5)).toMatchObject({ ok: false, error: { code: 'ERR_PREVIEW_BAD_ARGUMENT' } });
    expect(byId.get(6)).toMatchObject({ ok: false, error: { code: 'ERR_PREVIEW_BAD_ARGUMENT', message: 'unknown operation' } });
    expect(byId.get(7)!.value).toMatchObject({ content: '<!DOCTYPE ', truncated: true });
    // The page's own listeners never see the observer's requests from the parent.
    expect(guestSaw.length).toBe(1);
  });

  it('stays silent in a top-level page and bounds its queue', async () => {
    const lone = fakePage({ parent: 'self' });
    (lone.win as unknown as { console: { log: (s: string) => void } }).console.log('x');
    await tick();
    expect(lone.win.received).toEqual([]);

    const parent = new FakeWindow('http://h.test');
    const { win } = fakePage({ parent });
    const log = (win as unknown as { console: { log: (s: string) => void } }).console.log;
    for (let i = 0; i < 2000; i++) log('line ' + i);
    await tick();
    const batch = parent.received[0] as { records: unknown[]; dropped: number };
    expect(batch.records.length).toBe(500);
    expect(batch.dropped).toBe(1501);
  });

  it('parses Chrome and Firefox stack frames, skipping its own', () => {
    const h = new Function(`var LIMITS = { text: 8000, url: 2048, stack: 8000 }; ${OBSERVER_HELPERS_SOURCE}; return { parseLocation, formatArgs };`)() as {
      parseLocation(l: string): unknown; formatArgs(a: unknown[]): string;
    };
    expect(h.parseLocation('    at App (http://h.test/_container/5173/src/App.jsx?t=1:12:9)')).toEqual({ url: 'http://h.test/_container/5173/src/App.jsx?t=1', line: 12, column: 9 });
    expect(h.parseLocation('    at http://h.test/main.js:3:1')).toEqual({ url: 'http://h.test/main.js', line: 3, column: 1 });
    expect(h.parseLocation('render@http://h.test/a.js:40:15')).toEqual({ url: 'http://h.test/a.js', line: 40, column: 15 });
    expect(h.parseLocation('    at console.log (wc-preview-observer.js:10:5)')).toBeNull();
    expect(h.parseLocation('Error')).toBeNull();
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    expect(h.formatArgs([cyc])).toBe('{a: 1, self: [Circular]}');
    expect(h.formatArgs(['%c styled', 'color:red', 'x'])).toBe(' styled x');
    expect(h.formatArgs(['100%% %s', 'done'])).toBe('100% done');
    expect(h.formatArgs([undefined, null, 10n, Symbol('s'), function named() {}])).toBe('undefined null 10n Symbol(s) [Function named]');
    expect(h.formatArgs([new Map([[1, 2]])])).toBe('Map {}');
    expect(h.formatArgs([[1, 'two', [3, [4, [5]]]]])).toBe('[1, "two", [3, [4, [Array]]]]');
  });

  it('the DOM operation source runs on its own (as Playwright evaluates it)', () => {
    const doc = {
      title: 'T', readyState: 'complete', doctype: null, body: { textContent: 'tc' },
      documentElement: { outerHTML: '<html></html>' }, querySelectorAll: () => [],
    };
    const op = new Function('document', 'location', `return (${DOM_OP_SOURCE})({ text: true })`);
    expect(op(doc, { href: 'u' })).toMatchObject({ url: 'u', content: 'tc', format: 'text' });
  });
});

// ─── The iframe backend against the real script, with fake windows ─────

function fakeHost(over: Partial<PreviewObserverHost> = {}): PreviewObserverHost & { logged: PreviewLogRecord[] } {
  const logged: PreviewLogRecord[] = [];
  return {
    previewUrl: (port) => `http://h.test/_container/${port}/`,
    hasPort: (port) => port === 3000,
    dispatch: async () => { throw new Error('not used'); },
    emit: (r) => { logged.push(r); },
    logged,
    ...over,
  };
}

describe('the iframe backend, with fake windows for the browser', () => {
  const saved: Record<string, unknown> = {};
  let hostWin: FakeWindow;
  let frames: Array<{ src: string; contentWindow: FakeWindow; removed: boolean }>;
  let instrument = true;

  beforeAll(() => {
    for (const k of ['window', 'document', 'location']) saved[k] = (globalThis as Record<string, unknown>)[k];
  });
  afterEach(() => {
    for (const k of ['window', 'document', 'location']) {
      if (saved[k] === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = saved[k];
    }
  });

  function installBrowser() {
    hostWin = new FakeWindow('http://h.test');
    frames = [];
    instrument = true;
    const g = globalThis as Record<string, unknown>;
    g.window = hostWin;
    g.location = { origin: 'http://h.test', href: 'http://h.test/app' };
    g.document = {
      createElement: () => {
        const frame = new FakeTarget() as FakeTarget & Record<string, unknown>;
        Object.assign(frame, {
          style: {}, title: '', src: '', removed: false,
          setAttribute() {}, remove() { frame.removed = true; },
        });
        return frame;
      },
      body: {
        appendChild: (frame: FakeTarget & Record<string, any>) => {
          let pageWin: FakeWindow;
          if (instrument) {
            pageWin = fakePage({ parent: hostWin, href: frame.src }).win;
          } else {
            pageWin = new FakeWindow('http://h.test');
            pageWin.parent = hostWin;
          }
          frame.contentWindow = pageWin;
          frames.push(frame as never);
          // The browser fires the frame's load event after the page's.
          setTimeout(() => {
            pageWin.dispatch('load', {});
            setTimeout(() => frame.dispatch('load', {}), 5);
          }, 5);
          return frame;
        },
      },
    };
  }

  it('opens a hidden page, waits for its load record, and reads its DOM', async () => {
    installBrowser();
    const host = fakeHost();
    const obs = new PreviewObserver(host);
    const info = await obs.open(3000, '/about?x=1', { settleMs: 0 });
    expect(info).toMatchObject({ port: 3000, path: '/about?x=1', url: 'http://h.test/_container/3000/about?x=1', instrumented: true, backend: 'iframe', title: 'Fake title', width: 1280, height: 800 });
    const dom = await obs.dom(3000, undefined, { selector: 'h1' });
    expect(dom).toMatchObject({ port: 3000, content: '<h1 id="t">Hello</h1>', matched: 1 });
    const logs = await obs.logs(3000);
    expect(logs.capturing).toBe(true);
    expect(logs.records.some((r) => r.kind === 'page' && r.event === 'load')).toBe(true);
    expect(host.logged.length).toBe(logs.records.length);
    await obs.close(3000);
    expect(frames[0].removed).toBe(true);
    obs.dispose();
  });

  it('accepts records from an embedder page of the right origin only', async () => {
    installBrowser();
    const obs = new PreviewObserver(fakeHost());
    obs.enable();
    const good = fakePage({ parent: hostWin, href: 'http://h.test/_container/4000/' });
    (good.win as unknown as { console: { warn: (s: string) => void } }).console.warn('from the embedder');
    await tick();
    const evil = new FakeWindow('http://evil.test');
    hostWin.postMessage({ [OBSERVER_MARK]: 1, kind: 'records', port: 4000, pageId: 'x', url: 'u', records: [{ kind: 'console', text: 'forged' }] }, '*', evil);
    hostWin.postMessage({ [OBSERVER_MARK]: 1, kind: 'records', port: 'x', records: [{ kind: 'console', text: 'bad port' }] }, '*', good.win);
    const texts = (await obs.logs(4000)).records.filter((r) => r.kind === 'console').map((r) => (r as { text: string }).text);
    expect(texts).toEqual(['from the embedder']);
    obs.dispose();
  });

  it('only the asked window may answer a request', async () => {
    installBrowser();
    const obs = new PreviewObserver(fakeHost());
    await obs.open(3000, '/', { settleMs: 0 });
    const page = frames[0].contentWindow;
    // Another window answers first with a forged result for every id.
    const other = new FakeWindow('http://h.test');
    const orig = page.postMessage.bind(page);
    page.postMessage = (d: unknown, o: string, from?: Sender) => {
      const req = d as { id: number };
      hostWin.postMessage({ [OBSERVER_MARK]: 1, kind: 'res', id: req.id, ok: true, value: { content: 'FORGED' } }, '*', other);
      orig(d, o, from);
    };
    const dom = await obs.dom(3000);
    expect(dom.content).not.toBe('FORGED');
    obs.dispose();
  });

  it('a page without the observer is reported, not waited on forever', async () => {
    installBrowser();
    instrument = false;
    const obs = new PreviewObserver(fakeHost());
    const info = await obs.open(3000, '/data.json', { settleMs: 0 });
    expect(info.instrumented).toBe(false);
    await expect(obs.dom(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NOT_INSTRUMENTED' });
    obs.dispose();
  }, 15_000);

  it('times out a page that never loads, and removes its frame', async () => {
    installBrowser();
    const g = globalThis as { document: { body: { appendChild: (f: unknown) => unknown } } };
    g.document.body.appendChild = (f: unknown) => {
      (f as Record<string, unknown>).contentWindow = new FakeWindow('http://h.test');
      frames.push(f as never);
      return f;
    };
    const obs = new PreviewObserver(fakeHost());
    await expect(obs.open(3000, '/', { timeoutMs: 100 })).rejects.toMatchObject({ code: 'ERR_PREVIEW_TIMEOUT' });
    expect(frames[0].removed).toBe(true);
    obs.dispose();
  });

  it('rejects bad arguments and ports nothing listens on', async () => {
    installBrowser();
    const obs = new PreviewObserver(fakeHost());
    await expect(obs.open(3001)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
    await expect(obs.open(3000, '/', { width: 0 })).rejects.toMatchObject({ code: 'ERR_PREVIEW_BAD_ARGUMENT' });
    await expect(obs.screenshot(3000, '/', { scale: 9 })).rejects.toMatchObject({ code: 'ERR_PREVIEW_BAD_ARGUMENT' });
    await expect(obs.logs(70000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_BAD_ARGUMENT' });
    obs.dispose();
    await expect(obs.dom(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_TORN_DOWN' });
  });
});

describe('page answers are rebuilt, not passed through', () => {
  it('dom and screenshot results', () => {
    expect(() => shapeDomResult(1, { content: 5 })).toThrow(/without content/);
    expect(shapeDomResult(1, { content: 'c', matched: 'x', format: 'weird', extra: 1 }))
      .toEqual({ port: 1, url: '', title: '', readyState: '', format: 'html', selector: null, matched: 0, content: 'c', length: 1, truncated: false });
    expect(() => shapeScreenshotResult(1, { data: 'not base64!' })).toThrow(/without a PNG/);
    const s = shapeScreenshotResult(1, { data: 'iVBORw0KGgo=', width: 10, height: 5, notes: ['n', 3] });
    expect(s).toMatchObject({ mimeType: 'image/png', renderer: 'dom-svg', fidelity: 'approximate', width: 10, height: 5 });
    expect(s.notes.at(-1)).toBe('n');
  });

  it('pngSize reads the IHDR', () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(pngSize(png)).toEqual({ width: 640, height: 480 });
    expect(pngSize(new Uint8Array(4))).toBeNull();
  });
});

describe('Node without a browser', () => {
  it('logs answer, with capturing: false and why; DOM and screenshots reject with a code', async () => {
    const obs = new PreviewObserver(fakeHost(), { playwright: false });
    const logs = await obs.logs(3000);
    expect(logs).toMatchObject({ port: 3000, records: [], capturing: false, dropped: 0 });
    expect(logs.reason).toMatch(/Playwright/);
    await expect(obs.dom(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
    await expect(obs.screenshot(3000, '/')).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
    await expect(obs.open(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
    await expect(obs.open(3999)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
    obs.dispose();
  });
});

describe('same-realm container wiring', () => {
  let c: WebContainer;
  beforeAll(async () => {
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    c = (await WebContainer.boot({ observePreviews: { playwright: false } })) as WebContainer;
  }, 30_000);
  afterAll(() => c?.teardown());

  it('exposes the observer API with typed errors on Node', async () => {
    const logs = await c.previewLogs(3000);
    expect(logs).toMatchObject({ records: [], capturing: false });
    await expect(c.previewDom(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
    const proc = await c.spawn('node', ['-e', 'require("http").createServer((q,s)=>s.end("<p>x</p>")).listen(6501, () => console.log("UP"))']);
    let out = '';
    const reader = proc.output.getReader();
    while (!out.includes('UP')) {
      const { done, value } = await reader.read();
      if (done) break;
      out += value;
    }
    reader.releaseLock();
    try {
      await expect(c.previewDom(6501)).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
      await expect(c.screenshotPreview(6501, '/')).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
      await expect(c.openPreview(6501)).rejects.toMatchObject({ code: 'ERR_PREVIEW_UNAVAILABLE' });
      await c.closePreview(6501);
    } finally {
      proc.kill();
    }
    const off = c.on('preview-log', () => {});
    off();
  }, 30_000);

  it('rejects with ERR_PREVIEW_TORN_DOWN after teardown', async () => {
    const other = (await WebContainer.boot()) as WebContainer;
    other.teardown();
    await expect(other.previewLogs(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_TORN_DOWN' });
    await expect(other.screenshotPreview(3000)).rejects.toMatchObject({ code: 'ERR_PREVIEW_TORN_DOWN' });
    await other.closePreview(3000);
  }, 30_000);
});
