/**
 * Parity contract — forwardPreviewErrors end-to-end + setupConnect (last P0 debt).
 *
 * forwardPreviewErrors: boots the REAL container (precompiled kernel, Node
 * entry path) with { forwardPreviewErrors: true }, verifies boot registers the
 * forwarder as a preview script, then runs that exact injected script inside a
 * fake-window harness and asserts window errors / unhandled rejections /
 * console.error each postMessage a well-formed PreviewMessage to the parent —
 * and that the host side (notifyPreviewMessage) delivers it to on('preview-message').
 *
 * setupConnect: full logic under a fake window/document — path guard, opener
 * guard, iframe target URL, bidirectional postMessage proxying (opener→iframe,
 * iframe→opener), MessagePort transfer, and 'close' handling.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernelFromBytes } from '../src/kernel-bridge.js';
import { buildForwarderScript } from '../src/preview-forwarder.js';
import { PreviewMessageType } from '../src/types.js';
import { isPreviewMessage } from '../src/utils.js';
import { setupConnect } from '../src/connect.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await precompileKernelFromBytes(
    readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'))
  );
}, 30_000);

afterEach(() => {
  // boot() sets the singleton; clear it so each test boots fresh.
  (WebContainer as unknown as { instance: WebContainer | null }).instance = null;
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).document;
});

/** Minimal window double for running the self-contained forwarder script. */
interface FakeWindow {
  location: { host: string; hostname: string; port: string; protocol: string; pathname: string; search: string; hash: string };
  parent: { postMessage(data: unknown, origin: string): void } | FakeWindow;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  addEventListener(type: string, fn: (ev: unknown) => void): void;
  dispatch(type: string, ev: unknown): void;
  __wc_pf_installed?: boolean;
}
function makeFakeWindow(posted: unknown[]): FakeWindow {
  const w: FakeWindow = {
    location: { host: 'localhost:3000', hostname: 'localhost', port: '3000', protocol: 'http:', pathname: '/app', search: '?q=1', hash: '#top' },
    parent: { postMessage: (data: unknown) => posted.push(data) },
    listeners: new Map(),
    addEventListener(type, fn) {
      const arr = this.listeners.get(type) ?? [];
      arr.push(fn);
      this.listeners.set(type, arr);
    },
    dispatch(type, ev) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    },
  };
  return w;
}

describe('parity contract: forwardPreviewErrors end-to-end', () => {
  it('boot({forwardPreviewErrors:true}) registers the forwarder preview script', async () => {
    const c = await WebContainer.boot({ forwardPreviewErrors: true });
    const scripts = (c as unknown as { previewScripts: Array<{ src: string }> }).previewScripts;
    expect(scripts.length).toBeGreaterThanOrEqual(1);
    expect(scripts[0].src).toContain('__wc_pf_installed');
    expect(scripts[0].src).toContain('unhandledrejection');
    // full mode captures console.error too
    expect(scripts[0].src).toContain('console.error');
    c.teardown();
  }, 30_000);

  it("boot({forwardPreviewErrors:'exceptions-only'}) omits the console.error hook", async () => {
    const c = await WebContainer.boot({ forwardPreviewErrors: 'exceptions-only' });
    const scripts = (c as unknown as { previewScripts: Array<{ src: string }> }).previewScripts;
    expect(scripts[0].src).not.toContain('console.error');
    expect(scripts[0].src).toContain('unhandledrejection');
    c.teardown();
  }, 30_000);

  it('the injected script posts PreviewMessages for error/rejection/console.error', () => {
    const posted: unknown[] = [];
    const w = makeFakeWindow(posted);
    const fakeConsole = { error: (..._args: unknown[]) => {} };
    // Run the EXACT script boot() injects, in the fake window realm.
    const run = new Function('window', 'console', buildForwarderScript(true));
    run(w, fakeConsole);
    expect(w.__wc_pf_installed).toBe(true);

    w.dispatch('error', { error: new Error('boom'), message: 'boom' });
    w.dispatch('unhandledrejection', { reason: new Error('rej') });
    fakeConsole.error('bad', 42);

    expect(posted).toHaveLength(3);
    const [ex, ur, ce] = posted as Array<Record<string, unknown>>;
    expect(ex.type).toBe(PreviewMessageType.UncaughtException);
    expect(ex.message).toBe('boom');
    expect(ex.port).toBe(3000);
    expect(ex.pathname).toBe('/app');
    expect(ur.type).toBe(PreviewMessageType.UnhandledRejection);
    expect(ur.message).toBe('rej');
    expect(ce.type).toBe(PreviewMessageType.ConsoleError);
    expect(ce.args).toEqual(['bad', 42]);
    // every posted payload satisfies the upstream isPreviewMessage guard
    for (const p of posted) expect(isPreviewMessage(p)).toBe(true);
    // idempotent: re-running the script must not double-install
    run(w, fakeConsole);
    w.dispatch('error', { error: new Error('again'), message: 'again' });
    expect(posted).toHaveLength(4); // one listener, not two
  });

  it('host side: a posted PreviewMessage reaches on("preview-message") listeners', async () => {
    const c = await WebContainer.boot({ forwardPreviewErrors: true });
    const seen: unknown[] = [];
    c.on('preview-message', (m) => seen.push(m));
    // Simulate what attachHostMessageListener does on window message
    const posted: unknown[] = [];
    const w = makeFakeWindow(posted);
    const fakeConsole = { error: () => {} };
    new Function('window', 'console', buildForwarderScript(true))(w, fakeConsole);
    w.dispatch('error', { error: new Error('e2e'), message: 'e2e' });
    expect(isPreviewMessage(posted[0])).toBe(true);
    (c as unknown as { notifyPreviewMessage(m: unknown): void }).notifyPreviewMessage(posted[0]);
    expect(seen).toEqual([posted[0]]);
    c.teardown();
  }, 30_000);
});

/** Fake DOM for setupConnect. */
function makeConnectRealm(href: string, withOpener: boolean) {
  const openerPosted: Array<{ data: unknown; transfer: unknown[] }> = [];
  const iframePosted: Array<{ data: unknown; transfer: unknown[] }> = [];
  const listeners: Array<(ev: unknown) => void> = [];
  let closed = false;
  const opener = withOpener
    ? { postMessage: (data: unknown, _o: string, transfer: unknown[] = []) => openerPosted.push({ data, transfer }) }
    : null;
  const iframe = {
    style: {} as Record<string, string>,
    src: '',
    contentWindow: { postMessage: (data: unknown, _o: string, transfer: unknown[] = []) => iframePosted.push({ data, transfer }) },
  };
  const appended: unknown[] = [];
  const win = {
    location: { href },
    opener,
    close: () => { closed = true; },
    addEventListener: (_t: string, fn: (ev: unknown) => void) => listeners.push(fn),
  };
  const doc = {
    createElement: (_tag: string) => iframe,
    body: { appendChild: (el: unknown) => appended.push(el) },
  };
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  return {
    opener, iframe, appended, openerPosted, iframePosted,
    isClosed: () => closed,
    dispatchMessage: (ev: unknown) => listeners.forEach((fn) => fn(ev)),
  };
}

describe('parity contract: setupConnect', () => {
  it('throws off the /webcontainer/connect/ path (upstream requirement)', () => {
    makeConnectRealm('https://example.com/other/path', true);
    expect(() => setupConnect()).toThrowError(/webcontainer\/connect/);
  });

  it('throws without a window.opener (upstream requirement)', () => {
    makeConnectRealm('https://example.com/webcontainer/connect/abc', false);
    expect(() => setupConnect()).toThrowError(/opener/);
  });

  it('creates a hidden iframe at the editor origin, preserving the path', () => {
    const realm = makeConnectRealm('https://example.com/webcontainer/connect/tok-1', true);
    setupConnect();
    expect(realm.appended).toHaveLength(1);
    expect(realm.iframe.style.display).toBe('none');
    expect(realm.iframe.src).toBe('https://stackblitz.com/webcontainer/connect/tok-1');
  });

  it('honors options.editorOrigin', () => {
    const realm = makeConnectRealm('https://example.com/webcontainer/connect/tok-2', true);
    setupConnect({ editorOrigin: 'https://editor.local' });
    expect(realm.iframe.src).toBe('https://editor.local/webcontainer/connect/tok-2');
  });

  it('proxies opener→iframe and iframe→opener, transferring MessagePorts', () => {
    const realm = makeConnectRealm('https://example.com/webcontainer/connect/tok-3', true);
    setupConnect();
    // message from opener → forwarded to iframe
    realm.dispatchMessage({ source: realm.opener, data: { hello: 'editor' } });
    expect(realm.iframePosted).toEqual([{ data: { hello: 'editor' }, transfer: [] }]);
    // message from anyone else (the iframe) → forwarded to opener.
    // findMessagePorts detects ports via Object.prototype.toString ===
    // '[object MessagePort]' — true in browsers; Node's MessagePort tags as
    // EventTarget, so fake the browser tag to exercise the detection path.
    const port1 = { [Symbol.toStringTag]: 'MessagePort' } as unknown as MessagePort;
    realm.dispatchMessage({ source: realm.iframe.contentWindow, data: { reply: true, port: port1 } });
    expect(realm.openerPosted).toHaveLength(1);
    expect(realm.openerPosted[0].data).toEqual({ reply: true, port: port1 });
    expect(realm.openerPosted[0].transfer).toEqual([port1]);
  });

  it("closes the window on a 'close' message", () => {
    const realm = makeConnectRealm('https://example.com/webcontainer/connect/tok-4', true);
    setupConnect();
    expect(realm.isClosed()).toBe(false);
    realm.dispatchMessage({ source: realm.opener, data: 'close' });
    expect(realm.isClosed()).toBe(true);
  });
});
